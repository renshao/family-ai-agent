/**
 * What happens when a parent approves a request (PLAN.md §5 `approvals`).
 *
 * The approvals service (dashboard, build step 8) records decisions; the
 * feature that owns each kind supplies the side effect of an approval:
 * - `calendar_event`: the calendar tool creates the event (build step 7).
 * - `extra_time`: a `policy_grants` row is created (policy engine).
 * - `handle_change`: the member's handle is changed (family registry).
 *
 * Handlers are injected (see `createApp` deps) rather than imported, so the
 * approvals service doesn't depend on every feature, and tests can use fakes.
 */
import type { ApprovalKind } from "@family-ai/shared";
import type { DbOrTx } from "../db/client.ts";
import type { approvals } from "../db/schema/index.ts";

/** An `approvals` row. Its `payload` has already been validated against the kind's schema. */
export type ApprovalRow = typeof approvals.$inferSelect;

/**
 * Carries out an approved request.
 *
 * Called by the approvals service after it marks the row `approved`, inside
 * the same transaction when `tx` is a transaction: if the handler throws, the
 * approval is rolled back to `pending` and the parent sees the error, so an
 * approval never claims to have happened when it didn't.
 *
 * @param tx Database handle or open transaction to use for any writes.
 * @param approval The approved row (`familyId`, `requestedBy`, validated `payload`).
 * @param decidedBy The approving parent's user id.
 * @throws Error with a parent-readable message when the action can't be done
 *   (e.g. the handle was taken meanwhile, or the calendar server refused).
 */
export type ApprovalHandler = (tx: DbOrTx, approval: ApprovalRow, decidedBy: string) => Promise<void>;

/** One handler per kind. A kind without a handler can't be approved (only denied). */
export type ApprovalHandlers = Partial<Record<ApprovalKind, ApprovalHandler>>;
