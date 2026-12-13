/**
 * Invite-only signup: creating, previewing and redeeming invites.
 *
 * Redeeming an invite is the ONLY way an account can be created. better-auth
 * is configured to refuse every other sign-up path (see `src/auth/auth.ts`),
 * so this module is the single gate through which people enter a family.
 */
import { randomUUID } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Role } from "@family-ai/shared";
import type { Database, DbOrTx } from "../db/client.ts";
import { uniqueViolationConstraint } from "../db/errors.ts";
import { families, familyHandles, invites, users } from "../db/schema/index.ts";
import { NO_EMAIL_DOMAIN, isPlaceholderEmail } from "../mail/mailer.ts";
import { assignDefaultPolicy } from "../policy/service.ts";
import { generateInviteToken, hashInviteToken } from "./tokens.ts";

/** Why an invite operation failed. Each code maps to a message the client can show. */
export type InviteErrorCode =
  /** The handle belongs to someone else, or is promised to another open invite. */
  | "handle_taken"
  /** The token is unknown, already used or expired. Deliberately not more specific. */
  | "invalid_invite"
  /** A parent invite needs an email address for magic-link sign-in. */
  | "email_required"
  /** Another account already uses this email address. */
  | "email_taken";

/** An expected, user-facing invite failure (as opposed to a bug or outage). */
export class InviteError extends Error {
  /** Machine-readable reason. */
  readonly code: InviteErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Human-readable explanation, safe to show to the user.
   */
  constructor(code: InviteErrorCode, message: string) {
    super(message);
    this.name = "InviteError";
    this.code = code;
  }
}

/** Input for {@link createInvite}. Handle and display name are already validated by zod. */
export type CreateInviteInput = {
  /** Family the invitee will join. */
  familyId: string;
  /** Admin who created the invite, or null for the command-line bootstrap invite. */
  createdBy: string | null;
  /** Role the invitee will have. */
  role: Role;
  /** Handle reserved for the invitee (normalized lowercase). */
  handle: string;
  /** Display name for the invitee. */
  displayName: string;
  /** Hours until the invite expires. */
  ttlHours: number;
  /** Whether the invitee becomes a family admin. Only allowed for parents (also enforced by a DB check). */
  grantsAdmin?: boolean;
};

/**
 * Creates an invite and returns its secret token. The token is returned only
 * here and never stored; the caller must build the link immediately.
 *
 * @throws InviteError `handle_taken` if the handle is in use or promised to another open invite.
 */
export async function createInvite(
  db: Database,
  input: CreateInviteInput,
): Promise<{ token: string; expiresAt: Date }> {
  await assertHandleAvailable(db, input.familyId, input.handle);

  const token = generateInviteToken();
  const expiresAt = new Date(Date.now() + input.ttlHours * 60 * 60 * 1000);

  await db.insert(invites).values({
    familyId: input.familyId,
    role: input.role,
    handle: input.handle,
    displayName: input.displayName,
    grantsAdmin: input.grantsAdmin ?? false,
    tokenHash: hashInviteToken(token),
    createdBy: input.createdBy,
    expiresAt,
  });

  return { token, expiresAt };
}

/**
 * Checks that nobody in the family has `handle` and no open invite has
 * promised it. This is a friendly early check only: the real guarantee is
 * the `family_handles` primary key, enforced when the invite is redeemed.
 *
 * @throws InviteError `handle_taken`.
 */
async function assertHandleAvailable(db: DbOrTx, familyId: string, handle: string): Promise<void> {
  const [owned] = await db
    .select({ handle: familyHandles.handle })
    .from(familyHandles)
    .where(and(eq(familyHandles.familyId, familyId), eq(familyHandles.handle, handle)))
    .limit(1);

  const [promised] = await db
    .select({ id: invites.id })
    .from(invites)
    .where(
      and(
        eq(invites.familyId, familyId),
        eq(invites.handle, handle),
        isNull(invites.usedAt),
        gt(invites.expiresAt, sql`now()`),
      ),
    )
    .limit(1);

  if (owned || promised) {
    throw new InviteError("handle_taken", `@${handle} is already taken in this family.`);
  }
}

/** What the invitee sees before accepting. */
export type OpenInvite = {
  /** Name of the family being joined. */
  familyName: string;
  /** Role the invitee will have. */
  role: Role;
  /** Handle chosen by the inviter. */
  handle: string;
  /** Display name chosen by the inviter. */
  displayName: string;
};

/**
 * Looks up an invite that can still be redeemed.
 *
 * @returns The invite details, or null if the token is unknown, used or
 *   expired. The three cases are not distinguished, so the endpoint leaks
 *   nothing about which tokens once existed.
 */
export async function findOpenInvite(db: Database, token: string): Promise<OpenInvite | null> {
  const [row] = await db
    .select({
      familyName: families.name,
      role: invites.role,
      handle: invites.handle,
      displayName: invites.displayName,
    })
    .from(invites)
    .innerJoin(families, eq(families.id, invites.familyId))
    .where(
      and(
        eq(invites.tokenHash, hashInviteToken(token)),
        isNull(invites.usedAt),
        gt(invites.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Redeems an invite: creates the member's account and claims their handle.
 *
 * Everything happens in one transaction, so a failure at any step leaves the
 * invite unused and nothing half-created. The caller (the better-auth
 * endpoint) then starts a session for the returned user.
 *
 * @param input.token Secret token from the invite link.
 * @param input.email Invitee's email; required for parents, ignored otherwise.
 * @returns Id of the new user.
 * @throws InviteError `invalid_invite`, `email_required`, `email_taken` or `handle_taken`.
 */
export async function redeemInvite(
  db: Database,
  input: { token: string; email?: string | undefined },
): Promise<{ userId: string }> {
  return db.transaction(async (tx) => {
    // Step 1: claim the invite atomically. The conditional UPDATE succeeds for
    // exactly one request even if the link is opened twice at the same moment,
    // so an invite can never create two accounts.
    const [invite] = await tx
      .update(invites)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(invites.tokenHash, hashInviteToken(input.token)),
          isNull(invites.usedAt),
          gt(invites.expiresAt, sql`now()`),
        ),
      )
      .returning();
    if (!invite) {
      throw new InviteError("invalid_invite", "This invite link is invalid or has expired.");
    }

    // Step 2: choose the sign-in email. Parents need a real one for
    // magic-link sign-in. Teens and kids sign in with passkeys only, so they get
    // an undeliverable placeholder (better-auth requires every user to have one).
    const email = chooseEmail(invite.role, input.email);

    try {
      // Step 3: create the member with the role, handle and admin flag the
      // inviter chose. The invitee cannot change any of these.
      const [user] = await tx
        .insert(users)
        .values({
          familyId: invite.familyId,
          handle: invite.handle,
          displayName: invite.displayName,
          email,
          role: invite.role,
          isAdmin: invite.grantsAdmin,
        })
        .returning({ id: users.id });
      if (!user) throw new Error("User insert returned no row.");

      // Step 4: claim the handle in the family registry. Its primary key is
      // the real uniqueness guarantee across both members and agents.
      await tx.insert(familyHandles).values({
        familyId: invite.familyId,
        handle: invite.handle,
        ownerKind: "user",
        ownerId: user.id,
      });

      // Step 5: record who redeemed the invite, for the audit trail.
      await tx.update(invites).set({ usedBy: user.id }).where(eq(invites.id, invite.id));

      // Step 6: give the member their own copy of their role's default policy
      // (PLAN.md §6.5). Inside the transaction, so no member ever exists
      // without one; parents can adjust it later within the hard floors.
      await assignDefaultPolicy(tx, { familyId: invite.familyId, userId: user.id, role: invite.role });

      return { userId: user.id };
    } catch (error) {
      // Turn uniqueness races into clear errors; the transaction rolls back.
      const constraint = uniqueViolationConstraint(error);
      if (constraint?.includes("email")) {
        throw new InviteError("email_taken", "That email address is already used by another account.");
      }
      if (constraint) {
        throw new InviteError("handle_taken", `@${invite.handle} is already taken in this family.`);
      }
      throw error;
    }
  });
}

/**
 * Picks the stored email for a new member.
 *
 * @throws InviteError `email_required` for a parent without a usable email.
 */
function chooseEmail(role: Role, provided: string | undefined): string {
  if (role !== "parent") {
    // Random so the unique constraint never collides; never deliverable.
    return `${randomUUID()}@${NO_EMAIL_DOMAIN}`;
  }
  const email = provided?.trim().toLowerCase();
  if (!email || isPlaceholderEmail(email)) {
    throw new InviteError("email_required", "Parents need an email address to sign in.");
  }
  return email;
}
