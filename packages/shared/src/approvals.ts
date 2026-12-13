/**
 * Approval requests (PLAN.md §5 `approvals`): things a teen or kid (or the
 * agent on their behalf) asks a parent to decide.
 *
 * - `calendar_event`: the agent proposes a family-calendar event for a member
 *   whose calendar access is `propose` (PLAN.md §6.1 tools.calendar).
 * - `extra_time`: a child asks for more agent time tonight or more turns
 *   today. Approval creates a `policy_grants` row; the policy never changes.
 * - `handle_change`: a kid asks for a new @handle (PLAN.md §5: parents set
 *   kids' handles; a kid can request a change).
 *
 * Each kind has its own payload schema. The `approvals.payload` column is
 * validated against these on every write and read.
 */
import { z } from "zod";
import { APPROVAL_KINDS, APPROVAL_STATUSES, POLICY_GRANT_KINDS } from "./enums.ts";
import { HandleSchema } from "./handles.ts";

/** Longest free-text reason a child can attach to a request. */
export const APPROVAL_REASON_MAX_LENGTH = 200;

/** Payload of a `calendar_event` approval: the event the agent wants to add. */
export const CalendarEventPayload = z.object({
  /** Event title, e.g. "Mia: soccer practice". */
  title: z.string().trim().min(1).max(200),
  /** Start time (ISO 8601 with offset). For all-day events, local midnight of the first day. */
  start: z.iso.datetime({ offset: true }),
  /** End time (ISO 8601 with offset), after `start`. For all-day events, local midnight after the last day. */
  end: z.iso.datetime({ offset: true }),
  /** Whether it is an all-day event (times are then ignored by calendar apps). */
  allDay: z.boolean(),
  /** Optional place. */
  location: z.string().trim().max(200).optional(),
  /** Optional notes. */
  notes: z.string().trim().max(1000).optional(),
});
export type CalendarEventPayload = z.infer<typeof CalendarEventPayload>;

/** Payload of an `extra_time` approval: what the child is asking for. */
export const ExtraTimePayload = z.object({
  /** `extra_time` delays tonight's quiet hours by `amount` minutes; `extra_turns` adds `amount` turns today. */
  grantKind: z.enum(POLICY_GRANT_KINDS),
  /** Minutes (for extra_time) or turns (for extra_turns). Bounded like grants (`MAX_GRANT_*`). */
  amount: z.number().int().positive().max(12 * 60),
  /** The child's reason, shown to the parent, e.g. "Finishing my science project". */
  reason: z.string().trim().max(APPROVAL_REASON_MAX_LENGTH).default(""),
});
export type ExtraTimePayload = z.infer<typeof ExtraTimePayload>;

/** Payload of a `handle_change` approval. */
export const HandleChangePayload = z.object({
  /** The requested new handle (validated by the handle rules; availability is checked on approval). */
  newHandle: HandleSchema,
});
export type HandleChangePayload = z.infer<typeof HandleChangePayload>;

/** Payload schema for each approval kind. */
export const APPROVAL_PAYLOADS = {
  calendar_event: CalendarEventPayload,
  extra_time: ExtraTimePayload,
  handle_change: HandleChangePayload,
} as const satisfies Record<(typeof APPROVAL_KINDS)[number], z.ZodType>;

/** One approval request as shown to parents (dashboard) and to the requester. */
export const ApprovalView = z.object({
  /** Approval id (UUIDv7). */
  id: z.string(),
  /** What is being requested; decides the shape of `payload`. */
  kind: z.enum(APPROVAL_KINDS),
  /** The request details, matching the schema for `kind`. */
  payload: z.unknown(),
  /** Member who asked (or on whose behalf the agent asked); null if since removed. */
  requestedBy: z.string().nullable(),
  /** `pending` until a parent decides. */
  status: z.enum(APPROVAL_STATUSES),
  /** Parent who decided, or null while pending. */
  decidedBy: z.string().nullable(),
  /** When it was decided (ISO 8601), or null while pending. */
  decidedAt: z.string().nullable(),
  /** When it was requested (ISO 8601). */
  createdAt: z.string(),
});
export type ApprovalView = z.infer<typeof ApprovalView>;
