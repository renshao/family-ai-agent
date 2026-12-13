/**
 * The approval handlers this service ships with (see `handlers.ts` for the
 * contract):
 * - `extra_time` → a `policy_grants` row (access limits only; the child's
 *   policy never changes, PLAN.md §6.2).
 * - `handle_change` → the requester's handle changes in `users` and
 *   `family_handles` together.
 *
 * `calendar_event` is supplied by the calendar tool (build step 7) through
 * `createApp({ approvalHandlers })`, merged over these.
 *
 * Every handler runs inside the decision transaction: if it throws, the
 * approval goes back to `pending` and the parent sees the message.
 */
import { APPROVAL_PAYLOADS, MAX_GRANT_DAYS, WEEKDAYS, type AccessConfig } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { families, users } from "../db/schema/index.ts";
import { HandleChangeError, changeHandle } from "../family/handles.ts";
import { createGrant } from "../policy/grants.ts";
import { PolicyError } from "../policy/errors.ts";
import { MINUTES_PER_DAY, addDays, instantFor, localDateFor, minutesOf, weekdayOf } from "../policy/local-time.ts";
import { loadMemberPolicy } from "../policy/service.ts";
import type { ApprovalHandler, ApprovalHandlers, ApprovalRow } from "./handlers.ts";

/** Milliseconds in a day. */
const DAY_MS = MINUTES_PER_DAY * 60_000;

/**
 * When an approved `extra_turns` grant expires: the end of the family-local
 * day it was approved on (the next local midnight). Daily limits reset at
 * midnight, so extra turns are "for today" only.
 */
export function extraTurnsExpiry(timezone: string, now: Date): Date {
  return instantFor(timezone, addDays(localDateFor(timezone, now), 1), 0);
}

/**
 * When an approved `extra_time` grant expires: at the END of the first quiet
 * window that hasn't ended yet, i.e. "tonight's" quiet hours. The grant
 * delays that window's start by its minutes; expiring when the window ends
 * means it can never carry over to the next night.
 *
 * Windows are keyed by the evening they start (PLAN.md §6.1), so we look from
 * yesterday's window (whose morning part may still be running) forward one
 * week, and pick the first whose end is after `now`.
 *
 * Bound: if the member has no quiet hours in the coming week there is
 * nothing to delay; the grant then lapses at the end of today (the next
 * local midnight), which is always within `MAX_GRANT_DAYS`.
 *
 * @param quietHours The member's own quiet hours (from their policy).
 */
export function extraTimeExpiry(timezone: string, quietHours: AccessConfig["quietHours"], now: Date): Date {
  const today = localDateFor(timezone, now);
  for (let dayOffset = -1; dayOffset <= 7; dayOffset += 1) {
    const windowDate = addDays(today, dayOffset);
    const window = quietHours[WEEKDAYS[weekdayOf(windowDate)]!];
    if (!window) continue;
    const start = minutesOf(window.start);
    const end = minutesOf(window.end);
    if (start === end) continue;
    // Minutes from the window's evening midnight; an end before the start is the next morning.
    const endMinutes = end < start ? end + MINUTES_PER_DAY : end;
    const endsAt = instantFor(timezone, windowDate, endMinutes);
    if (endsAt.getTime() > now.getTime()) {
      // Never past the grant lifetime bound (a window can't be that long, but stay safe).
      return new Date(Math.min(endsAt.getTime(), now.getTime() + MAX_GRANT_DAYS * DAY_MS));
    }
  }
  return extraTurnsExpiry(timezone, now);
}

/** The requester of an approval, who must still be a member of its family. */
async function requesterOf(tx: DbOrTx, approval: ApprovalRow) {
  if (!approval.requestedBy) throw new Error("The member who asked is no longer in the family.");
  const [member] = await tx
    .select({ id: users.id, timezone: families.timezone })
    .from(users)
    .innerJoin(families, eq(families.id, users.familyId))
    // Family scoping: the requester is looked up in the approval's own family.
    .where(and(eq(users.id, approval.requestedBy), eq(users.familyId, approval.familyId)))
    .limit(1);
  if (!member) throw new Error("The member who asked is no longer in the family.");
  return member;
}

/**
 * `extra_time` handler: creates the grant the child asked for.
 *
 * The amount was bounded when the request was made and is re-checked by
 * `createGrant` (`MAX_GRANT_*`), so an approval can never grant more than a
 * parent could grant by hand. The expiry is computed here, at approval time,
 * so a request approved late still only covers tonight / today.
 *
 * @throws Error with a parent-readable message if the member is gone or the grant is out of bounds.
 */
export function extraTimeHandler(now: () => Date = () => new Date()): ApprovalHandler {
  return async (tx, approval) => {
    const payload = APPROVAL_PAYLOADS.extra_time.parse(approval.payload);
    const member = await requesterOf(tx, approval);
    const at = now();
    const policy = await loadMemberPolicy(tx, { familyId: approval.familyId, userId: member.id });
    const expiresAt =
      payload.grantKind === "extra_turns"
        ? extraTurnsExpiry(member.timezone, at)
        : extraTimeExpiry(member.timezone, policy.config.access.quietHours, at);
    try {
      await createGrant(tx, {
        familyId: approval.familyId,
        userId: member.id,
        kind: payload.grantKind,
        amount: payload.amount,
        expiresAt,
        approvalId: approval.id,
        now: at,
      });
    } catch (error) {
      // Re-throw with the plain message; the route shows it to the parent.
      if (error instanceof PolicyError) throw new Error(error.message);
      throw error;
    }
  };
}

/**
 * `handle_change` handler: gives the requester their new handle.
 *
 * @throws Error "@x is already taken in this family." when someone got it
 *   first (checked again here, inside the transaction, not only at request time).
 */
export const handleChangeHandler: ApprovalHandler = async (tx, approval) => {
  const payload = APPROVAL_PAYLOADS.handle_change.parse(approval.payload);
  const member = await requesterOf(tx, approval);
  try {
    await changeHandle(tx, {
      familyId: approval.familyId,
      ownerKind: "user",
      ownerId: member.id,
      handle: payload.newHandle,
    });
  } catch (error) {
    if (error instanceof HandleChangeError) throw new Error(error.message);
    throw error;
  }
};

/**
 * The built-in handlers. `now` is injectable so tests can approve at a fixed
 * local time and check the grant expiry.
 */
export function builtinApprovalHandlers(now?: () => Date): ApprovalHandlers {
  return { extra_time: extraTimeHandler(now), handle_change: handleChangeHandler };
}
