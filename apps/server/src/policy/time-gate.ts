/**
 * The time gate (PLAN.md §7, step 2 of an agent turn): quiet hours, the daily
 * turn limit and the hidden daily cost cap, all for the member who triggered
 * the turn ("access rules follow the person", §2.3), in the family's time zone.
 * Also daily usage accounting and the quiet-hours check used to mute push
 * notifications.
 *
 * The gate runs before any model call. If it says no, the agent loop posts
 * the friendly message instead of replying and records the turn as
 * `blocked_time` (quiet hours) or `blocked_limit` (daily limit or cost cap).
 */
import { DAILY_LIMIT_NOTICE_PREFIX, QUIET_HOURS_NOTICE_PREFIX, WEEKDAYS, type AccessConfig } from "@family-ai/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Database, DbOrTx } from "../db/client.ts";
import { families, usageDaily, users } from "../db/schema/index.ts";
import { activeGrantTotals } from "./grants.ts";
import {
  MINUTES_PER_DAY,
  addDays,
  formatClock,
  instantFor,
  localDateFor,
  localDateTimeFor,
  minutesOf,
  weekdayOf,
} from "./local-time.ts";
import { loadMemberPolicy } from "./service.ts";

export { localDateFor } from "./local-time.ts";

/** Millionths of a US dollar per dollar; `cost_micros` columns use this unit. */
export const MICROS_PER_USD = 1_000_000;

/** Local hour (24h) before which a quiet-hours end time counts as "the morning" in messages. */
const MORNING_ENDS_HOUR = 12;

/** Why the time gate refused a turn. */
export type TimeGateReason = "quiet_hours" | "daily_limit" | "cost_cap";

/** Result of {@link checkTimeGate}. */
export type TimeGateResult =
  | {
      /** The member may use the agent now. */
      allowed: true;
      /** The family's local date now; pass it to {@link recordUsage}. */
      localDate: string;
    }
  | {
      /** The member may not use the agent now. */
      allowed: false;
      /** Which rule refused: maps to agent turn status `blocked_time` or `blocked_limit`. */
      reason: TimeGateReason;
      /** Friendly text to show the member, written so a kid understands it. */
      message: string;
      /** When the member can try again, if known. */
      until?: Date;
      /** The family's local date now. */
      localDate: string;
    };

/** Whether quiet hours are in force, and until when. */
export type QuietHoursStatus =
  | {
      /** Not in quiet hours. */
      quiet: false;
    }
  | {
      /** In quiet hours. */
      quiet: true;
      /** When quiet hours end. */
      endsAt: Date;
      /** End as local minutes since the window's evening (may exceed a day), for messages. */
      endsAtMinutes: number;
    };

/**
 * Pure quiet-hours check.
 *
 * Windows are keyed by the evening they start (PLAN.md §6.1): `fri` covers
 * Friday night into Saturday morning. So at a given local date and time, two
 * windows can apply: yesterday's (if it crosses midnight, we may still be in
 * its morning part) and today's. Times are compared on the local wall clock,
 * which keeps daylight-saving changes correct: "07:00" means 07:00 on the
 * family's clocks whatever the UTC offset that morning.
 *
 * An active `extra_time` grant delays the START of a window by
 * `extraMinutes`; the end never moves. If the delayed start reaches the end,
 * there are no quiet hours that night. A window whose start equals its end
 * is treated as no window.
 *
 * @param input.timezone The family's IANA time zone.
 * @param input.quietHours The member's quiet hours (from their own policy).
 * @param input.now The moment to check.
 * @param input.extraMinutes Total minutes from active `extra_time` grants (0 if none).
 */
export function quietHoursStatus(input: {
  timezone: string;
  quietHours: AccessConfig["quietHours"];
  now: Date;
  extraMinutes: number;
}): QuietHoursStatus {
  const local = localDateTimeFor(input.timezone, input.now);

  // Yesterday's window first (its morning part), then today's.
  for (const dayOffset of [-1, 0]) {
    const windowDate = addDays(local.date, dayOffset);
    const key = WEEKDAYS[weekdayOf(windowDate)];
    const window = key ? input.quietHours[key] : null;
    if (!window) continue;

    const start = minutesOf(window.start);
    const end = minutesOf(window.end);
    if (start === end) continue;

    // Minutes measured from midnight at the start of the window's evening.
    const windowEnd = end < start ? end + MINUTES_PER_DAY : end;
    const windowStart = start + input.extraMinutes;
    const nowInWindowDay = local.minutes - dayOffset * MINUTES_PER_DAY;
    if (windowStart <= nowInWindowDay && nowInWindowDay < windowEnd) {
      return { quiet: true, endsAt: instantFor(input.timezone, windowDate, windowEnd), endsAtMinutes: windowEnd };
    }
  }
  return { quiet: false };
}

/** Friendly quiet-hours message, e.g. "It's quiet time until 7:00 am — see you in the morning!". */
function quietHoursMessage(endsAtMinutes: number): string {
  const endHour = Math.floor((endsAtMinutes % MINUTES_PER_DAY) / 60);
  const farewell = endHour < MORNING_ENDS_HOUR ? "see you in the morning!" : "see you then!";
  return `${QUIET_HOURS_NOTICE_PREFIX} ${formatClock(endsAtMinutes)} — ${farewell}`;
}

/**
 * The time gate for one agent turn.
 *
 * Steps (each refuses on its own, checked in this order so the most
 * understandable reason is shown first):
 * 1. Quiet hours, delayed by active `extra_time` grants → `quiet_hours`.
 * 2. Daily turn limit plus active `extra_turns` grants, against today's
 *    `usage_daily.turns` → `daily_limit`.
 * 3. Hidden daily cost cap, against today's `usage_daily.cost_micros` →
 *    `cost_cap`. Grants never raise it: it is the backstop against runaway
 *    spend, and the message deliberately doesn't mention money.
 *
 * "Today" is the family's local date. Note the check and the later
 * `recordUsage` are separate statements, so two turns started at the same
 * instant can both pass at limit − 1; the overshoot is at most the number of
 * simultaneous turns, which is acceptable for a soft daily limit.
 *
 * @param input.access The triggering member's own access rules (the effective policy's `access`).
 * @param input.timezone The family's IANA time zone (`families.timezone`).
 * @param input.now The current time (injectable for tests).
 * @throws RangeError for an invalid time zone; database errors propagate.
 *   The caller must treat a throw as "not allowed" (fail closed).
 */
export async function checkTimeGate(
  db: DbOrTx,
  input: { userId: string; familyId: string; timezone: string; access: AccessConfig; now: Date },
): Promise<TimeGateResult> {
  const localDate = localDateFor(input.timezone, input.now);
  const grants = await activeGrantTotals(db, { familyId: input.familyId, userId: input.userId, now: input.now });
  const nextMidnight = instantFor(input.timezone, addDays(localDate, 1), 0);

  // Step 1: quiet hours.
  const quiet = quietHoursStatus({
    timezone: input.timezone,
    quietHours: input.access.quietHours,
    now: input.now,
    extraMinutes: grants.extraMinutes,
  });
  if (quiet.quiet) {
    return {
      allowed: false,
      reason: "quiet_hours",
      message: quietHoursMessage(quiet.endsAtMinutes),
      until: quiet.endsAt,
      localDate,
    };
  }

  const usage = await usageFor(db, { familyId: input.familyId, userId: input.userId, localDate });

  // Step 2: daily turn limit (null = unlimited), raised by extra_turns grants.
  const { dailyTurnLimit, dailyCostCapUsd } = input.access;
  if (dailyTurnLimit !== null && usage.turns >= dailyTurnLimit + grants.extraTurns) {
    return {
      allowed: false,
      reason: "daily_limit",
      message: `${DAILY_LIMIT_NOTICE_PREFIX}. They come back at midnight — see you tomorrow!`,
      until: nextMidnight,
      localDate,
    };
  }

  // Step 3: hidden cost cap (null = none). Not raised by grants.
  if (dailyCostCapUsd !== null && usage.costMicros >= dailyCostCapUsd * MICROS_PER_USD) {
    return {
      allowed: false,
      reason: "cost_cap",
      message: "I need a rest for the rest of today. Let's pick this up again tomorrow!",
      until: nextMidnight,
      localDate,
    };
  }

  return { allowed: true, localDate };
}

/** Today's usage counters for a member; zeros if nothing was recorded yet. */
async function usageFor(
  db: DbOrTx,
  input: { familyId: string; userId: string; localDate: string },
): Promise<{ turns: number; costMicros: number }> {
  const [row] = await db
    .select({ turns: usageDaily.turns, costMicros: usageDaily.costMicros })
    .from(usageDaily)
    .where(
      and(
        eq(usageDaily.userId, input.userId),
        eq(usageDaily.localDate, input.localDate),
        eq(usageDaily.familyId, input.familyId),
      ),
    )
    .limit(1);
  return row ?? { turns: 0, costMicros: 0 };
}

/** "YYYY-MM-DD", as produced by {@link localDateFor}. */
const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Adds to a member's usage for one local day, atomically: a single
 * `INSERT … ON CONFLICT DO UPDATE` that increments the counters in the
 * database, so concurrent turns never lose an update.
 *
 * Family scoping: an existing row is only updated if it belongs to `familyId`.
 *
 * @param input.localDate The local date from {@link checkTimeGate} / {@link localDateFor}
 *   at the start of the turn (a turn that runs past midnight counts for the day it started).
 * @param input.turns Turns to add (usually 1).
 * @param input.tokens Input plus output tokens to add.
 * @param input.costMicros Cost to add, in millionths of a dollar.
 * @throws Error for negative or non-integer amounts, a malformed date, or a
 *   row that belongs to another family.
 */
export async function recordUsage(
  db: DbOrTx,
  input: { userId: string; familyId: string; localDate: string; turns: number; tokens: number; costMicros: number },
): Promise<void> {
  if (!LOCAL_DATE_PATTERN.test(input.localDate)) throw new Error(`Malformed local date "${input.localDate}".`);
  for (const amount of [input.turns, input.tokens, input.costMicros]) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Usage amounts must be non-negative integers.");
  }

  const rows = await db
    .insert(usageDaily)
    .values({
      userId: input.userId,
      familyId: input.familyId,
      localDate: input.localDate,
      turns: input.turns,
      tokens: input.tokens,
      costMicros: input.costMicros,
    })
    .onConflictDoUpdate({
      target: [usageDaily.userId, usageDaily.localDate],
      set: {
        turns: sql`${usageDaily.turns} + excluded.turns`,
        tokens: sql`${usageDaily.tokens} + excluded.tokens`,
        costMicros: sql`${usageDaily.costMicros} + excluded.cost_micros`,
      },
      setWhere: eq(usageDaily.familyId, input.familyId),
    })
    .returning({ userId: usageDaily.userId });
  if (rows.length === 0) throw new Error("Usage row belongs to another family.");
}

/**
 * Whether a member is in their quiet hours at `now` (their own policy, their
 * family's time zone, active `extra_time` grants applied). Used to mute push
 * notifications: "a child's quiet hours also mute that child's push
 * notifications" (PLAN.md §6.2).
 *
 * @returns False for an unknown user (nothing to mute).
 * @throws Database errors propagate.
 */
export async function isInQuietHours(db: Database, input: { userId: string; now: Date }): Promise<boolean> {
  const [member] = await db
    .select({ familyId: users.familyId, timezone: families.timezone })
    .from(users)
    .innerJoin(families, eq(families.id, users.familyId))
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!member) return false;

  const policy = await loadMemberPolicy(db, { familyId: member.familyId, userId: input.userId });
  const grants = await activeGrantTotals(db, { familyId: member.familyId, userId: input.userId, now: input.now });
  return quietHoursStatus({
    timezone: member.timezone,
    quietHours: policy.config.access.quietHours,
    now: input.now,
    extraMinutes: grants.extraMinutes,
  }).quiet;
}

/**
 * Builds the `shouldNotify` hook for web push: a member should be notified
 * unless they are in quiet hours right now.
 *
 * @returns `(userId) => Promise<boolean>`; true = send the push. Unknown users
 *   get true here only because {@link isInQuietHours} says "not quiet"; the
 *   push code has no subscriptions for them anyway. Database errors propagate.
 */
export function createShouldNotify(db: Database): (userId: string) => Promise<boolean> {
  return async (userId) => !(await isInQuietHours(db, { userId, now: new Date() }));
}
