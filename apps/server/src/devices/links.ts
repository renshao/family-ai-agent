/**
 * Device links (PLAN.md §9.1): one-time links that sign an existing member in
 * on another device, which then saves its own passkey.
 *
 * Who may make one (enforced here, not in the routes, so no caller can skip it):
 * - any active member, for themselves ("add another device");
 * - an admin parent, for a teen or kid in their family (recovery for a child
 *   with no signed-in device). Not for another parent: that would let one
 *   parent read the other's private agent chat.
 *
 * A link is a bearer credential for a whole account, so: the token has 256
 * bits of randomness and only its SHA-256 is stored; it works once; it expires
 * after {@link DEVICE_LINK_TTL_MINUTES}; and making a new link for a member
 * cancels their older open ones, so at most one works at a time. Redeeming it
 * is announced (see `devices/notify.ts`): to the member, and for a teen or kid
 * to their parents.
 */
import { DEVICE_LINK_TTL_MINUTES, isMinorRole, type DeviceLinkHistoryItem, type DeviceLinkPreview, type Role } from "@family-ai/shared";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "../db/client.ts";
import { deviceLinks, families, users } from "../db/schema/index.ts";
import { generateInviteToken, hashInviteToken } from "../invites/tokens.ts";

/** How many past links the parents' history shows per member. */
export const DEVICE_LINK_HISTORY_LIMIT = 10;

/** Why a device link could not be made or used. */
export type DeviceLinkErrorCode =
  /** The target member doesn't exist in the caller's family (or isn't active). */
  | "member_not_found"
  /** The caller may not make a link for that member. */
  | "not_allowed"
  /** The link is unknown, used, replaced, expired, or its member was suspended. */
  | "invalid_link";

/** A device-link failure with a stable code for the API. */
export class DeviceLinkError extends Error {
  readonly code: DeviceLinkErrorCode;

  constructor(code: DeviceLinkErrorCode, message: string) {
    super(message);
    this.name = "DeviceLinkError";
    this.code = code;
  }
}

/** The signed-in member asking to make a link. */
export type DeviceLinkActor = {
  /** Their user id. */
  id: string;
  /** Their family; the target must be in the same one. */
  familyId: string;
  /** Their role. */
  role: Role;
  /** Whether they are a family admin. */
  isAdmin: boolean;
};

/**
 * Makes a device link for `targetUserId`, cancelling that member's older open links.
 *
 * @returns The secret token (the only copy; it goes into the link) and when it expires.
 * @throws DeviceLinkError `member_not_found` if the target isn't an active member of
 *   the actor's family; `not_allowed` if the actor may not make links for them.
 */
export async function createDeviceLink(
  db: Database,
  input: { actor: DeviceLinkActor; targetUserId: string; now?: Date },
): Promise<{ token: string; expiresAt: Date }> {
  const { actor, targetUserId } = input;
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    // Family scoping: the target is looked up inside the actor's family only,
    // so another family's member is indistinguishable from a missing one.
    const [target] = await tx
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(and(eq(users.id, targetUserId), eq(users.familyId, actor.familyId), eq(users.status, "active")))
      .limit(1);
    if (!target) throw new DeviceLinkError("member_not_found", "No such member in your family.");

    // Who may make a link for whom (see the module comment).
    const forSelf = target.id === actor.id;
    const adminRecovery = actor.isAdmin && actor.role === "parent" && isMinorRole(target.role);
    if (!forSelf && !adminRecovery) {
      throw new DeviceLinkError(
        "not_allowed",
        "You can make a device link for yourself, or (as an admin) for a teen or kid.",
      );
    }

    // At most one working link per member: cancel any older open ones.
    await tx
      .update(deviceLinks)
      .set({ revokedAt: now })
      .where(
        and(
          eq(deviceLinks.familyId, actor.familyId),
          eq(deviceLinks.userId, target.id),
          isNull(deviceLinks.usedAt),
          isNull(deviceLinks.revokedAt),
          gt(deviceLinks.expiresAt, now),
        ),
      );

    const token = generateInviteToken();
    const expiresAt = new Date(now.getTime() + DEVICE_LINK_TTL_MINUTES * 60_000);
    await tx.insert(deviceLinks).values({
      familyId: actor.familyId,
      userId: target.id,
      createdBy: actor.id,
      tokenHash: hashInviteToken(token),
      expiresAt,
    });
    return { token, expiresAt };
  });
}

/** Conditions for a link that still works: unused, not replaced, not expired. */
function openLinkConditions(tokenHash: string, now: Date) {
  return and(
    eq(deviceLinks.tokenHash, tokenHash),
    isNull(deviceLinks.usedAt),
    isNull(deviceLinks.revokedAt),
    gt(deviceLinks.expiresAt, now),
  );
}

/**
 * What the new device shows before signing in: whose account, made by whom.
 *
 * @returns The preview, or null if the link doesn't work (for any reason, so a
 *   guesser learns nothing about which links exist).
 */
export async function previewDeviceLink(db: Database, token: string, now = new Date()): Promise<DeviceLinkPreview | null> {
  const maker = alias(users, "maker");
  const [row] = await db
    .select({
      familyName: families.name,
      displayName: users.displayName,
      handle: users.handle,
      role: users.role,
      userId: users.id,
      createdBy: deviceLinks.createdBy,
      makerName: maker.displayName,
      expiresAt: deviceLinks.expiresAt,
    })
    .from(deviceLinks)
    // Joins pin the member and family to the link's own family.
    .innerJoin(users, and(eq(users.id, deviceLinks.userId), eq(users.familyId, deviceLinks.familyId)))
    .innerJoin(families, eq(families.id, deviceLinks.familyId))
    .leftJoin(maker, and(eq(maker.id, deviceLinks.createdBy), eq(maker.familyId, deviceLinks.familyId)))
    .where(and(openLinkConditions(hashInviteToken(token), now), eq(users.status, "active")))
    .limit(1);
  if (!row) return null;

  return {
    familyName: row.familyName,
    displayName: row.displayName,
    handle: row.handle,
    role: row.role,
    madeBy: row.createdBy && row.createdBy !== row.userId ? (row.makerName ?? "A parent") : null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** A redeemed link: whose account a device just signed in to. */
export type RedeemedDeviceLink = {
  /** The link's id. */
  linkId: string;
  /** The member's family. */
  familyId: string;
  /** The member the device is now signed in as. */
  userId: string;
  /** Who made the link (the member, or an admin), or null if since deleted. */
  createdBy: string | null;
};

/**
 * Uses a device link: marks it used and returns whose account to sign in to.
 * The caller (the better-auth endpoint) creates the session.
 *
 * Single use is enforced by one conditional UPDATE: of two simultaneous
 * redemptions only one matches `used_at IS NULL`, so only one gets a session.
 * The member must still be active, checked in the same statement, so a link
 * made before a suspension can't be used after it.
 *
 * @throws DeviceLinkError `invalid_link` if the link doesn't work, for any reason.
 */
export async function redeemDeviceLink(db: Database, token: string, now = new Date()): Promise<RedeemedDeviceLink> {
  const [link] = await db
    .update(deviceLinks)
    .set({ usedAt: now })
    .where(
      and(
        openLinkConditions(hashInviteToken(token), now),
        sql`exists (select 1 from ${users} where ${users.id} = ${deviceLinks.userId}
          and ${users.familyId} = ${deviceLinks.familyId} and ${users.status} = 'active')`,
      ),
    )
    .returning({
      linkId: deviceLinks.id,
      familyId: deviceLinks.familyId,
      userId: deviceLinks.userId,
      createdBy: deviceLinks.createdBy,
    });
  if (!link) {
    throw new DeviceLinkError("invalid_link", "This link has expired or was already used. Make a new one.");
  }
  return link;
}

/**
 * A member's recent device links for the parents' area, newest first. The
 * caller checks that the reader is a parent in the same family.
 */
export async function listDeviceLinks(
  db: Database,
  input: { familyId: string; userId: string; now?: Date },
): Promise<DeviceLinkHistoryItem[]> {
  const now = input.now ?? new Date();
  const maker = alias(users, "maker");
  const rows = await db
    .select({
      id: deviceLinks.id,
      createdBy: deviceLinks.createdBy,
      makerName: maker.displayName,
      expiresAt: deviceLinks.expiresAt,
      usedAt: deviceLinks.usedAt,
      revokedAt: deviceLinks.revokedAt,
      createdAt: deviceLinks.createdAt,
    })
    .from(deviceLinks)
    .leftJoin(maker, and(eq(maker.id, deviceLinks.createdBy), eq(maker.familyId, deviceLinks.familyId)))
    .where(and(eq(deviceLinks.familyId, input.familyId), eq(deviceLinks.userId, input.userId)))
    .orderBy(desc(deviceLinks.createdAt))
    .limit(DEVICE_LINK_HISTORY_LIMIT);

  return rows.map((row) => ({
    id: row.id,
    madeBy: row.makerName,
    madeBySelf: row.createdBy === input.userId,
    state: row.usedAt ? "used" : row.revokedAt ? "replaced" : row.expiresAt <= now ? "expired" : "open",
    createdAt: row.createdAt.toISOString(),
    usedAt: row.usedAt?.toISOString() ?? null,
  }));
}
