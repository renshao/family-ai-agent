/**
 * Weekly summaries for parents (PLAN.md §8 step 8, §6.1 `oversight.weeklySummary`).
 *
 * Once a week, in each family's own time zone, every teen and kid whose
 * policy has `weeklySummary: true` gets a digest of the previous Monday–Sunday:
 * turns, tokens, cost, active days, flagged/blocked/distress counts and how
 * often quiet hours or the daily limit said no. COUNTS ONLY: no message text,
 * no categories, nothing a child said. That keeps the summary consistent with
 * every `parentVisibility`, including `none` (whose sentence for the child
 * still mentions "a weekly usage summary" when it is on).
 *
 * Scheduling is deliberately simple: the job runs every hour for every
 * family; {@link digestWeek} says which week is due (the last full week, once
 * it is Monday 08:00 local or later), and the unique index on
 * `(user_id, week_start)` makes building it idempotent. So a server that was
 * down on Monday morning catches up as soon as it is back.
 */
import { WeeklyDigestStats, type OversightConfig, type Role } from "@family-ai/shared";
import { and, between, eq, gte, inArray, isNull, lt, sql, sum } from "drizzle-orm";
import type { Database, DbOrTx } from "../db/client.ts";
import { agentTurns, families, moderationEvents, usageDaily, users, weeklyDigests } from "../db/schema/index.ts";
import { addDays, instantFor, localDateTimeFor } from "../policy/local-time.ts";
import { loadMemberPolicy } from "../policy/service.ts";
import { pushToParents } from "../push/parents.ts";
import type { PushSend } from "../push/web-push.ts";

/** Local time on Monday after which last week's digest is due: 08:00, so it arrives with breakfast, not at midnight. */
export const DIGEST_DUE_MINUTES = 8 * 60;

/** Where the digest notification takes a parent. */
export const DIGESTS_URL = "/parents/summaries";

/** A Monday–Sunday local week. */
export type DigestWeek = {
  /** Monday, "YYYY-MM-DD". */
  weekStart: string;
  /** Sunday, "YYYY-MM-DD" (inclusive). */
  weekEnd: string;
};

/**
 * The most recent full week whose digest is due at `now` in `timezone`: last
 * week once it is Monday {@link DIGEST_DUE_MINUTES} or later, otherwise
 * (early Monday morning) the week before that, which was already due.
 */
export function digestWeek(timezone: string, now: Date): DigestWeek {
  const local = localDateTimeFor(timezone, now);
  const daysSinceMonday = (local.weekday + 6) % 7;
  let thisMonday = addDays(local.date, -daysSinceMonday);
  if (daysSinceMonday === 0 && local.minutes < DIGEST_DUE_MINUTES) thisMonday = addDays(thisMonday, -7);
  return { weekStart: addDays(thisMonday, -7), weekEnd: addDays(thisMonday, -1) };
}

/**
 * Counts for one child and week. Reads only counters and statuses, never
 * message bodies.
 *
 * @param input.timezone The family's zone: the week runs from Monday 00:00
 *   to the next Monday 00:00 on the family's clocks.
 */
export async function weeklyStats(
  db: DbOrTx,
  input: { familyId: string; userId: string; timezone: string } & DigestWeek,
): Promise<WeeklyDigestStats> {
  const from = instantFor(input.timezone, input.weekStart, 0);
  const to = instantFor(input.timezone, addDays(input.weekEnd, 1), 0);

  // Usage counters are already per local day.
  const [usage] = await db
    .select({
      turns: sum(usageDaily.turns),
      tokens: sum(usageDaily.tokens),
      costMicros: sum(usageDaily.costMicros),
      activeDays: sql<number>`count(*) filter (where ${usageDaily.turns} > 0)`,
    })
    .from(usageDaily)
    .where(
      and(
        eq(usageDaily.familyId, input.familyId),
        eq(usageDaily.userId, input.userId),
        between(usageDaily.localDate, input.weekStart, input.weekEnd),
      ),
    );

  // Moderation outcomes about this child (any stage).
  const [moderation] = await db
    .select({
      flagged: sql<number>`count(*) filter (where ${moderationEvents.verdict} = 'flag')`,
      blocked: sql<number>`count(*) filter (where ${moderationEvents.verdict} = 'block')`,
      distress: sql<number>`count(*) filter (where ${moderationEvents.isDistress})`,
    })
    .from(moderationEvents)
    .where(
      and(
        eq(moderationEvents.familyId, input.familyId),
        eq(moderationEvents.subjectUserId, input.userId),
        gte(moderationEvents.createdAt, from),
        lt(moderationEvents.createdAt, to),
      ),
    );

  // Times the time gate said no.
  const [refusals] = await db
    .select({
      quiet: sql<number>`count(*) filter (where ${agentTurns.status} = 'blocked_time')`,
      limit: sql<number>`count(*) filter (where ${agentTurns.status} = 'blocked_limit')`,
    })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.familyId, input.familyId),
        eq(agentTurns.triggeredByUserId, input.userId),
        gte(agentTurns.startedAt, from),
        lt(agentTurns.startedAt, to),
      ),
    );

  return WeeklyDigestStats.parse({
    turns: Number(usage?.turns ?? 0),
    tokens: Number(usage?.tokens ?? 0),
    costMicros: Number(usage?.costMicros ?? 0),
    activeDays: Number(usage?.activeDays ?? 0),
    flagged: Number(moderation?.flagged ?? 0),
    blocked: Number(moderation?.blocked ?? 0),
    distress: Number(moderation?.distress ?? 0),
    quietHoursRefusals: Number(refusals?.quiet ?? 0),
    limitRefusals: Number(refusals?.limit ?? 0),
  });
}

/** A teen or kid with their oversight settings. */
type Child = { id: string; displayName: string; role: Role; oversight: OversightConfig };

/** Active teens and kids of the family whose parents get a weekly summary. */
async function childrenWithSummary(db: DbOrTx, familyId: string): Promise<Child[]> {
  const rows = await db
    .select({ id: users.id, displayName: users.displayName, role: users.role })
    .from(users)
    .where(and(eq(users.familyId, familyId), inArray(users.role, ["teen", "kid"]), eq(users.status, "active")));
  const children: Child[] = [];
  for (const row of rows) {
    // Through loadMemberPolicy: an invalid stored policy falls back to the
    // role default, which has weekly summaries on.
    const policy = await loadMemberPolicy(db, { familyId, userId: row.id });
    if (policy.config.oversight.weeklySummary) children.push({ ...row, oversight: policy.config.oversight });
  }
  return children;
}

/**
 * Builds and stores the due week's digests for one family. Idempotent: a
 * child who already has a digest for that week is skipped.
 *
 * @returns The digests created by this call (empty if they all existed).
 */
export async function buildWeeklyDigests(
  db: Database,
  input: { familyId: string; now: Date },
): Promise<(typeof weeklyDigests.$inferSelect)[]> {
  const [family] = await db.select({ timezone: families.timezone }).from(families).where(eq(families.id, input.familyId));
  if (!family) return [];
  const week = digestWeek(family.timezone, input.now);

  const created: (typeof weeklyDigests.$inferSelect)[] = [];
  for (const child of await childrenWithSummary(db, input.familyId)) {
    const stats = await weeklyStats(db, { familyId: input.familyId, userId: child.id, timezone: family.timezone, ...week });
    const [row] = await db
      .insert(weeklyDigests)
      .values({ familyId: input.familyId, userId: child.id, ...week, stats })
      .onConflictDoNothing({ target: [weeklyDigests.userId, weeklyDigests.weekStart] })
      .returning();
    if (row) created.push(row);
  }
  return created;
}

/**
 * One line per child for the push, e.g. "Mia: 42 turns, 2 flagged". Counts
 * only; flags and distress are mentioned so a parent knows to look.
 */
export function digestPushBody(lines: { displayName: string; stats: WeeklyDigestStats }[]): string {
  return lines
    .map(({ displayName, stats }) => {
      const parts = [`${stats.turns} ${stats.turns === 1 ? "turn" : "turns"}`];
      const flagged = stats.flagged + stats.blocked;
      if (flagged > 0) parts.push(`${flagged} flagged`);
      if (stats.distress > 0) parts.push(`${stats.distress} distress`);
      return `${displayName}: ${parts.join(", ")}`;
    })
    .join(" · ");
}

/**
 * Pushes the due week's undelivered digests of one family to its parents and
 * stamps `delivered_at` when at least one device accepted. Undelivered
 * digests are retried on the next hourly run, for as long as their week is
 * the due one.
 *
 * @returns How many devices accepted the push.
 */
export async function deliverWeeklyDigests(
  db: Database,
  send: PushSend | null,
  input: { familyId: string; now: Date },
): Promise<number> {
  if (!send) return 0;
  const [family] = await db.select({ timezone: families.timezone }).from(families).where(eq(families.id, input.familyId));
  if (!family) return 0;
  const week = digestWeek(family.timezone, input.now);

  const pending = await db
    .select({ id: weeklyDigests.id, stats: weeklyDigests.stats, displayName: users.displayName })
    .from(weeklyDigests)
    .innerJoin(users, and(eq(users.id, weeklyDigests.userId), eq(users.familyId, input.familyId)))
    .where(
      and(
        eq(weeklyDigests.familyId, input.familyId),
        eq(weeklyDigests.weekStart, week.weekStart),
        isNull(weeklyDigests.deliveredAt),
      ),
    );
  if (pending.length === 0) return 0;

  const delivered = await pushToParents(db, send, input.familyId, {
    title: "Weekly summary",
    body: digestPushBody(pending.map((row) => ({ displayName: row.displayName, stats: WeeklyDigestStats.parse(row.stats) }))),
    url: DIGESTS_URL,
  });
  if (delivered > 0) {
    await db
      .update(weeklyDigests)
      .set({ deliveredAt: sql`now()` })
      .where(
        and(
          eq(weeklyDigests.familyId, input.familyId),
          inArray(
            weeklyDigests.id,
            pending.map((row) => row.id),
          ),
        ),
      );
  }
  return delivered;
}

/**
 * The scheduled job: for every family, build the due digests and push them.
 * One family's failure is logged and doesn't stop the others.
 */
export async function runWeeklyDigests(db: Database, send: PushSend | null, now: Date = new Date()): Promise<void> {
  const all = await db.select({ id: families.id }).from(families);
  for (const family of all) {
    try {
      await buildWeeklyDigests(db, { familyId: family.id, now });
      await deliverWeeklyDigests(db, send, { familyId: family.id, now });
    } catch (error) {
      console.error(`[digests] weekly digest for family ${family.id} failed`, error);
    }
  }
}

