/**
 * Request and response shapes for the approvals API (`/api/approvals`) and
 * the access-status API (`/api/access`) that the kid screens use to ask for
 * more time (PLAN.md §8 steps 5 and 8).
 *
 * Who may do what (enforced by the server, described here for clients):
 * - Teens and kids create `extra_time` and `handle_change` requests, always
 *   for themselves. `calendar_event` requests are only created by the agent's
 *   calendar tool on a member's behalf, never over this API.
 * - Every member lists their own requests; parents list the whole family's.
 * - Only admin parents approve or deny.
 */
import { z } from "zod";
import {
  APPROVAL_PAYLOADS,
  ApprovalView,
  ExtraTimePayload,
  HandleChangePayload,
  type CalendarEventPayload,
} from "./approvals.ts";
import { APPROVAL_STATUSES, type ApprovalKind } from "./enums.ts";

/**
 * Body of `POST /api/approvals`. Strict: there is no field naming who the
 * request is for, because it is always for the signed-in member, and unknown
 * fields (e.g. a smuggled `requestedBy`) are rejected rather than ignored.
 */
export const CreateApprovalRequest = z.discriminatedUnion("kind", [
  z
    .object({
      /** More agent time tonight (`grantKind: extra_time`) or more turns today (`extra_turns`). */
      kind: z.literal("extra_time"),
      /** What is asked for; amounts are bounded like grants (`MAX_GRANT_*`). */
      payload: ExtraTimePayload,
    })
    .strict(),
  z
    .object({
      /** A new @handle for the requester. */
      kind: z.literal("handle_change"),
      /** The requested handle (format-checked; availability is checked on request and on approval). */
      payload: HandleChangePayload,
    })
    .strict(),
]);
export type CreateApprovalRequest = z.infer<typeof CreateApprovalRequest>;

/** Body of `POST /api/approvals/:id/decision` (admin parents only). */
export const DecideApprovalRequest = z
  .object({
    /** `approve` carries the request out (e.g. creates the grant); `deny` only records the decision. */
    decision: z.enum(["approve", "deny"]),
  })
  .strict();
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequest>;

/** Query of `GET /api/approvals`. */
export const ApprovalListQuery = z.object({
  /** Only requests in this state; omit for all (newest first, capped). */
  status: z.enum(APPROVAL_STATUSES).optional(),
});
export type ApprovalListQuery = z.infer<typeof ApprovalListQuery>;

/** Response of `GET /api/approvals`. */
export const ApprovalListResponse = z.object({
  /** Requests, pending first, then newest first. Parents get the family's; others their own. */
  approvals: z.array(ApprovalView),
});
export type ApprovalListResponse = z.infer<typeof ApprovalListResponse>;

/**
 * Response of `GET /api/access/me`: where the signed-in member stands with
 * their own access rules right now. Kid screens use it to explain limits in
 * plain words and to choose what "Ask a parent for more time" asks for.
 */
export const AccessStatusResponse = z.object({
  /** Whether quiet hours are in force right now (after any `extra_time` grants). */
  quietNow: z.boolean(),
  /** When the current quiet hours end (ISO 8601), or null when not in quiet hours. */
  quietUntil: z.string().nullable(),
  /** Agent turns used today (family-local day). */
  turnsUsedToday: z.number().int().nonnegative(),
  /** Daily turn limit from the member's policy, or null for unlimited. Grants are not included. */
  dailyTurnLimit: z.number().int().positive().nullable(),
  /** Extra turns from active grants, on top of `dailyTurnLimit`. */
  extraTurns: z.number().int().nonnegative(),
  /** Minutes by which active `extra_time` grants delay quiet hours. */
  extraMinutes: z.number().int().nonnegative(),
  /** True when today's turns (limit plus grants) are used up. Never says anything about the hidden cost cap. */
  turnLimitReached: z.boolean(),
});
export type AccessStatusResponse = z.infer<typeof AccessStatusResponse>;

/**
 * Plain-language summary of what a request asks for, for notifications and
 * the inbox, e.g. "30 more minutes tonight", "10 more turns today",
 * "a new handle: @mia_b", "add “Soccer” to the calendar".
 *
 * @param kind The approval kind.
 * @param payload The stored payload; anything that doesn't match the kind's
 *   schema is described generically instead of throwing.
 */
export function describeApprovalRequest(kind: ApprovalKind, payload: unknown): string {
  const parsed = APPROVAL_PAYLOADS[kind].safeParse(payload);
  if (!parsed.success) return "a request";
  if (kind === "extra_time") {
    const extra = parsed.data as ExtraTimePayload;
    return extra.grantKind === "extra_turns"
      ? `${extra.amount} more ${extra.amount === 1 ? "turn" : "turns"} today`
      : `${extra.amount} more minutes tonight`;
  }
  if (kind === "handle_change") return `a new handle: @${(parsed.data as HandleChangePayload).newHandle}`;
  return `add “${(parsed.data as CalendarEventPayload).title}” to the calendar`;
}
