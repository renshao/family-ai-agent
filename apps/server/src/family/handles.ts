/**
 * Changing an existing @handle (a member's, after an approved
 * `handle_change` request, or the agent's, from the persona editor).
 *
 * Handles are unique per family across members and the agent (PLAN.md §5).
 * The `family_handles` registry enforces that with its primary key; the
 * owner's own row (`users.handle` or `agents.handle`) is a copy that must
 * change in the same transaction, so the two can never disagree.
 *
 * Family scoping: every statement is filtered by `family_id`, so a handle can
 * only ever be changed for an owner inside the caller's family.
 */
import type { HandleOwnerKind } from "@family-ai/shared";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { uniqueViolationConstraint } from "../db/errors.ts";
import { agents, familyHandles, invites, users } from "../db/schema/index.ts";

/** Why a handle change failed. */
export type HandleChangeErrorCode =
  /** Someone else in the family has (or an open invite promises) the handle. */
  | "handle_taken"
  /** The owner does not exist in this family. */
  | "owner_not_found";

/** An expected handle-change failure, with a message safe to show to a parent. */
export class HandleChangeError extends Error {
  /** Machine-readable reason. */
  readonly code: HandleChangeErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Explanation safe to show to the user.
   */
  constructor(code: HandleChangeErrorCode, message: string) {
    super(message);
    this.name = "HandleChangeError";
    this.code = code;
  }
}

/**
 * Whether `handle` is free for `owner` in the family: not registered to
 * anyone else, and not promised by an open (unused, unexpired) invite.
 * A friendly early check; the registry's primary key is the real guarantee.
 */
export async function isHandleAvailable(
  db: DbOrTx,
  input: { familyId: string; handle: string; ownerKind: HandleOwnerKind; ownerId: string },
): Promise<boolean> {
  const [owned] = await db
    .select({ ownerKind: familyHandles.ownerKind, ownerId: familyHandles.ownerId })
    .from(familyHandles)
    .where(and(eq(familyHandles.familyId, input.familyId), eq(familyHandles.handle, input.handle)))
    .limit(1);
  if (owned && !(owned.ownerKind === input.ownerKind && owned.ownerId === input.ownerId)) return false;

  const [promised] = await db
    .select({ id: invites.id })
    .from(invites)
    .where(
      and(
        eq(invites.familyId, input.familyId),
        eq(invites.handle, input.handle),
        isNull(invites.usedAt),
        gt(invites.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  return !promised;
}

/**
 * Changes a member's or the agent's handle in the registry and in the owner's
 * own row. Call inside a transaction: both updates must land together.
 *
 * Steps:
 * 1. Early availability check (other owners, open invites) for a clear error.
 * 2. Update the owner's `family_handles` row. Its primary key
 *    `(family_id, handle)` turns a concurrent claim of the same handle into a
 *    unique violation, reported as `handle_taken`.
 * 3. Update `users.handle` or `agents.handle` (both also unique per family).
 *
 * Old messages are unaffected: mentions are stored as `<@uuid>` tokens.
 *
 * @param input.handle The new handle, already validated with `HandleSchema`.
 * @throws HandleChangeError `handle_taken` or `owner_not_found`.
 */
export async function changeHandle(
  tx: DbOrTx,
  input: { familyId: string; ownerKind: HandleOwnerKind; ownerId: string; handle: string },
): Promise<void> {
  // Step 1.
  if (!(await isHandleAvailable(tx, input))) {
    throw new HandleChangeError("handle_taken", `@${input.handle} is already taken in this family.`);
  }

  try {
    // Step 2: the registry row of this owner, in this family only.
    const registry = await tx
      .update(familyHandles)
      .set({ handle: input.handle })
      .where(
        and(
          eq(familyHandles.familyId, input.familyId),
          eq(familyHandles.ownerKind, input.ownerKind),
          eq(familyHandles.ownerId, input.ownerId),
        ),
      )
      .returning({ handle: familyHandles.handle });
    if (registry.length === 0) throw new HandleChangeError("owner_not_found", "No such member in this family.");

    // Step 3: the owner's own copy.
    const owner =
      input.ownerKind === "user"
        ? await tx
            .update(users)
            .set({ handle: input.handle, updatedAt: sql`now()` })
            .where(and(eq(users.id, input.ownerId), eq(users.familyId, input.familyId)))
            .returning({ id: users.id })
        : await tx
            .update(agents)
            .set({ handle: input.handle })
            .where(and(eq(agents.id, input.ownerId), eq(agents.familyId, input.familyId)))
            .returning({ id: agents.id });
    if (owner.length === 0) throw new HandleChangeError("owner_not_found", "No such member in this family.");
  } catch (error) {
    if (uniqueViolationConstraint(error)) {
      throw new HandleChangeError("handle_taken", `@${input.handle} is already taken in this family.`);
    }
    throw error;
  }
}
