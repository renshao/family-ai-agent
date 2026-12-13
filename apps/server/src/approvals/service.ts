/**
 * Approval requests (PLAN.md §5 `approvals`, §8 step 8): creating, listing
 * and deciding them.
 *
 * Who may do what:
 * - Create: teens and kids ask for `extra_time` and `handle_change`, only for
 *   themselves ({@link requestForSelf}). `calendar_event` requests are made
 *   by the agent's calendar tool on a member's behalf ({@link createApproval}).
 * - List: parents see every request in their family; everyone else sees only
 *   their own.
 * - Decide: active admin parents of the same family only. Approving runs the
 *   kind's handler inside the same transaction as the status change, so an
 *   approval is never recorded without its effect (or vice versa).
 *
 * Family scoping: every query filters by `family_id`; ids from another
 * family behave exactly like ids that don't exist.
 */
import {
  APPROVAL_PAYLOADS,
  MAX_GRANT_EXTRA_MINUTES,
  MAX_GRANT_EXTRA_TURNS,
  isMinorRole,
  type ApprovalKind,
  type ApprovalStatus,
  type ApprovalView,
  type Role,
} from "@family-ai/shared";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Database, DbOrTx } from "../db/client.ts";
import { approvals, users } from "../db/schema/index.ts";
import { isHandleAvailable } from "../family/handles.ts";
import type { ApprovalHandlers, ApprovalRow } from "./handlers.ts";

/** Most requests returned by one list call. */
export const MAX_APPROVALS_LISTED = 100;

/** Why an approvals operation failed. Routes map each code to an HTTP status. */
export type ApprovalErrorCode =
  /** The payload doesn't match the kind's schema or bounds. → 400 */
  | "invalid_payload"
  /** The requester isn't an active member of the family. → 404 */
  | "member_not_found"
  /** The caller may not do this (e.g. a parent asking for extra time, a non-admin deciding). → 403 */
  | "forbidden"
  /** The member already has a pending request of this kind. → 409 */
  | "already_pending"
  /** The requested handle is taken. → 409 */
  | "handle_taken"
  /** No such approval in this family. → 404 */
  | "not_found"
  /** The approval was already approved or denied. → 409 */
  | "already_decided"
  /** Approving ran the kind's handler and it failed; nothing was changed. → 409 */
  | "action_failed";

/** An expected approvals failure, with a message safe to show to the user. */
export class ApprovalError extends Error {
  /** Machine-readable reason. */
  readonly code: ApprovalErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Explanation safe to show to the user.
   */
  constructor(code: ApprovalErrorCode, message: string) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

/** Converts a row to the API shape. */
export function toApprovalView(row: ApprovalRow): ApprovalView {
  return {
    id: row.id,
    kind: row.kind,
    payload: row.payload,
    requestedBy: row.requestedBy,
    status: row.status,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Validates a payload against its kind's schema, plus the grant bounds for
 * `extra_time` (the schema allows up to 720 for both grant kinds; extra turns
 * are capped lower, exactly like a parent's own grants).
 *
 * @returns The parsed (normalized) payload.
 * @throws ApprovalError `invalid_payload`.
 */
export function parseApprovalPayload(kind: ApprovalKind, payload: unknown): unknown {
  const parsed = APPROVAL_PAYLOADS[kind].safeParse(payload);
  if (!parsed.success) {
    throw new ApprovalError("invalid_payload", parsed.error.issues.map((issue) => issue.message).join("; "));
  }
  if (kind === "extra_time") {
    const extra = APPROVAL_PAYLOADS.extra_time.parse(parsed.data);
    const max = extra.grantKind === "extra_turns" ? MAX_GRANT_EXTRA_TURNS : MAX_GRANT_EXTRA_MINUTES;
    if (extra.amount > max) {
      throw new ApprovalError("invalid_payload", `You can ask for at most ${max} at a time.`);
    }
  }
  return parsed.data;
}

/** Input for {@link createApproval}. */
export type CreateApprovalInput = {
  /** Family of the requester. Must come from trusted server state (the session or the agent turn). */
  familyId: string;
  /** What is requested. */
  kind: ApprovalKind;
  /** Untrusted payload; validated here against `APPROVAL_PAYLOADS[kind]`. */
  payload: unknown;
  /** The member who asked, or on whose behalf the agent asked. Must be active in `familyId`. */
  requestedBy: string;
};

/**
 * Stores a new pending request. The low-level entry point, also used by the
 * agent's calendar tool for `calendar_event` proposals. It does NOT check
 * who may ask for what (see {@link requestForSelf} for the member rules) and
 * does not notify anyone: call `notifyParentsOfRequest` after it.
 *
 * @returns The stored row.
 * @throws ApprovalError `invalid_payload` or `member_not_found`.
 */
export async function createApproval(db: DbOrTx, input: CreateApprovalInput): Promise<ApprovalRow> {
  const payload = parseApprovalPayload(input.kind, input.payload);

  // Family scoping: the requester must be an active member of this family.
  const [requester] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, input.requestedBy), eq(users.familyId, input.familyId), eq(users.status, "active")))
    .limit(1);
  if (!requester) throw new ApprovalError("member_not_found", "No such member in this family.");

  const [row] = await db
    .insert(approvals)
    .values({ familyId: input.familyId, kind: input.kind, payload, requestedBy: requester.id })
    .returning();
  if (!row) throw new Error("Approval insert returned no row.");
  return row;
}

/** Kinds a member may request for themselves over the API. */
const SELF_SERVICE_KINDS: readonly ApprovalKind[] = ["extra_time", "handle_change"];

/**
 * A teen or kid asks for something for themselves.
 *
 * Rules, in order:
 * 1. Only teens and kids: parents have no limits to extend and set their own
 *    handles; calendar proposals come from the agent, not from this path.
 * 2. One pending request per kind, so a child can't flood their parents.
 *    Checked under a lock on the member's row so two taps can't both pass.
 * 3. For a handle change, the handle must be free right now (it is checked
 *    again when a parent approves).
 * 4. Store it via {@link createApproval}; `requestedBy` is always the caller.
 *
 * @throws ApprovalError `forbidden`, `already_pending`, `handle_taken`,
 *   `invalid_payload` or `member_not_found`.
 */
export async function requestForSelf(
  db: Database,
  input: { familyId: string; member: { id: string; role: Role }; kind: ApprovalKind; payload: unknown },
): Promise<ApprovalRow> {
  // Rule 1.
  if (!isMinorRole(input.member.role) || !SELF_SERVICE_KINDS.includes(input.kind)) {
    throw new ApprovalError("forbidden", "Only teens and kids can ask for this.");
  }
  const payload = parseApprovalPayload(input.kind, input.payload);

  return db.transaction(async (tx) => {
    // Rule 2: serialize this member's requests, then look for a pending one.
    await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, input.member.id), eq(users.familyId, input.familyId)))
      .for("update");
    const [pending] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.familyId, input.familyId),
          eq(approvals.requestedBy, input.member.id),
          eq(approvals.kind, input.kind),
          eq(approvals.status, "pending"),
        ),
      )
      .limit(1);
    if (pending) throw new ApprovalError("already_pending", "You already asked; a parent hasn't answered yet.");

    // Rule 3.
    if (input.kind === "handle_change") {
      const { newHandle } = APPROVAL_PAYLOADS.handle_change.parse(payload);
      const free = await isHandleAvailable(tx, {
        familyId: input.familyId,
        handle: newHandle,
        ownerKind: "user",
        ownerId: input.member.id,
      });
      if (!free) throw new ApprovalError("handle_taken", `@${newHandle} is already taken in this family.`);
    }

    // Rule 4.
    return createApproval(tx, { familyId: input.familyId, kind: input.kind, payload, requestedBy: input.member.id });
  });
}

/**
 * Lists requests visible to `viewer`: the whole family's for parents, only
 * their own for teens and kids. Pending first, then newest first.
 */
export async function listApprovals(
  db: DbOrTx,
  input: { familyId: string; viewer: { id: string; role: Role }; status?: ApprovalStatus },
): Promise<ApprovalRow[]> {
  const conditions = [eq(approvals.familyId, input.familyId)];
  // A child never sees a sibling's requests.
  if (input.viewer.role !== "parent") conditions.push(eq(approvals.requestedBy, input.viewer.id));
  if (input.status) conditions.push(eq(approvals.status, input.status));
  return db
    .select()
    .from(approvals)
    .where(and(...conditions))
    .orderBy(asc(sql`${approvals.status} <> 'pending'`), desc(approvals.id))
    .limit(MAX_APPROVALS_LISTED);
}

/** Input for {@link decideApproval}. */
export type DecideApprovalInput = {
  /** The deciding parent's family; the approval must be in it. */
  familyId: string;
  /** The approval to decide. */
  approvalId: string;
  /** The deciding parent's user id; must be an active admin of `familyId`. */
  decidedBy: string;
  /** `approve` runs the kind's handler; `deny` only records the decision. */
  decision: "approve" | "deny";
  /** Handlers per kind (built-ins merged with injected ones). */
  handlers: ApprovalHandlers;
};

/**
 * Approves or denies a pending request.
 *
 * Steps:
 * 1. The decider must be an active admin of the family. Routes check this
 *    too; repeating it here means no other caller can skip it.
 * 2. In one transaction: lock the approval (family-scoped) so two parents
 *    deciding at once serialize, and refuse anything not `pending`.
 * 3. On approve, re-validate the stored payload (it is JSON from the
 *    database) and make sure a handler exists for the kind.
 * 4. Record the decision (`status`, `decided_by`, `decided_at`).
 * 5. On approve, run the handler in the same transaction. If it throws, the
 *    whole transaction rolls back: the request stays `pending` and the
 *    parent gets the handler's message (e.g. "@x is already taken").
 *
 * @returns The decided row.
 * @throws ApprovalError `forbidden`, `not_found`, `already_decided`,
 *   `invalid_payload` or `action_failed`.
 */
export async function decideApproval(db: Database, input: DecideApprovalInput): Promise<ApprovalRow> {
  // Step 1.
  const [decider] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, input.decidedBy),
        eq(users.familyId, input.familyId),
        eq(users.isAdmin, true),
        eq(users.status, "active"),
      ),
    )
    .limit(1);
  if (!decider) throw new ApprovalError("forbidden", "Only a family admin can decide requests.");

  return db.transaction(async (tx) => {
    // Step 2.
    const [current] = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.id, input.approvalId), eq(approvals.familyId, input.familyId)))
      .for("update");
    if (!current) throw new ApprovalError("not_found", "No such request.");
    if (current.status !== "pending") throw new ApprovalError("already_decided", "This request was already decided.");

    // Step 3.
    const handler = input.handlers[current.kind];
    if (input.decision === "approve") {
      parseApprovalPayload(current.kind, current.payload);
      if (!handler) {
        throw new ApprovalError("action_failed", "This kind of request can't be approved on this server yet; deny it instead.");
      }
    }

    // Step 4.
    const [decided] = await tx
      .update(approvals)
      .set({
        status: input.decision === "approve" ? "approved" : "denied",
        decidedBy: input.decidedBy,
        decidedAt: sql`now()`,
      })
      .where(and(eq(approvals.id, current.id), eq(approvals.familyId, input.familyId)))
      .returning();
    if (!decided) throw new Error("Approval update returned no row.");

    // Step 5: the effect, atomically with the decision.
    if (input.decision === "approve" && handler) {
      try {
        await handler(tx, decided, input.decidedBy);
      } catch (error) {
        console.warn(`[approvals] approving ${decided.id} (${decided.kind}) failed:`, error);
        const message = error instanceof Error && error.message ? error.message : "The request couldn't be carried out.";
        throw new ApprovalError("action_failed", message);
      }
    }
    return decided;
  });
}
