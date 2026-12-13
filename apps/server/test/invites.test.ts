/**
 * Invite-only signup (src/invites/service.ts): creating, previewing and
 * redeeming invites, and the database guarantees behind them.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { familyHandles, invites, users } from "../src/db/schema/index.ts";
import { createInvite, findOpenInvite, redeemInvite } from "../src/invites/service.ts";
import { hashInviteToken } from "../src/invites/tokens.ts";
import { NO_EMAIL_DOMAIN } from "../src/mail/mailer.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** Creates a family and an invite for a kid with the given handle. */
async function kidInvite(handle: string) {
  const family = await createFamily(testDb.db);
  const invite = await createInvite(testDb.db, {
    familyId: family.id,
    createdBy: null,
    role: "kid",
    handle,
    displayName: "Kiddo",
    ttlHours: 24,
  });
  return { family, ...invite };
}

describe("createInvite and findOpenInvite", () => {
  it("previews an open invite without revealing internals", async () => {
    const { token } = await kidInvite("mia");
    expect(await findOpenInvite(testDb.db, token)).toEqual({
      familyName: "Test Family",
      role: "kid",
      handle: "mia",
      displayName: "Kiddo",
    });
  });

  it("stores only a hash of the token", async () => {
    const { token } = await kidInvite("leo");
    const rows = await testDb.db.select({ tokenHash: invites.tokenHash }).from(invites);
    expect(rows.some((r) => r.tokenHash === token)).toBe(false);
  });

  it("returns null for an unknown token", async () => {
    expect(await findOpenInvite(testDb.db, "nope")).toBeNull();
  });

  it("refuses a handle the family's agent already has", async () => {
    const family = await createFamily(testDb.db);
    await expect(
      createInvite(testDb.db, {
        familyId: family.id,
        createdBy: null,
        role: "kid",
        handle: "sage",
        displayName: "X",
        ttlHours: 1,
      }),
    ).rejects.toMatchObject({ code: "handle_taken" });
  });

  it("refuses a handle promised to another open invite", async () => {
    const { family } = await kidInvite("ava");
    await expect(
      createInvite(testDb.db, {
        familyId: family.id,
        createdBy: null,
        role: "teen",
        handle: "AVA",
        displayName: "Other",
        ttlHours: 1,
      }),
    ).rejects.toMatchObject({ code: "handle_taken" });
  });

  it("allows the same handle in a different family", async () => {
    await kidInvite("sam");
    await expect(kidInvite("sam")).resolves.toBeTruthy();
  });
});

describe("redeemInvite", () => {
  it("creates the member with the inviter's choices and claims the handle", async () => {
    const { family, token } = await kidInvite("zoe");
    const { userId } = await redeemInvite(testDb.db, { token, email: "ignored@example.com" });

    const [user] = await testDb.db.select().from(users).where(eq(users.id, userId));
    expect(user).toMatchObject({ familyId: family.id, role: "kid", handle: "zoe", isAdmin: false });
    // Kids get an undeliverable placeholder, never the email they typed.
    expect(user?.email.endsWith(`@${NO_EMAIL_DOMAIN}`)).toBe(true);

    const [handle] = await testDb.db
      .select()
      .from(familyHandles)
      .where(eq(familyHandles.ownerId, userId));
    expect(handle).toMatchObject({ familyId: family.id, handle: "zoe", ownerKind: "user" });

    const [invite] = await testDb.db.select().from(invites).where(eq(invites.usedBy, userId));
    expect(invite?.usedAt).toBeInstanceOf(Date);
  });

  it("works only once", async () => {
    const { token } = await kidInvite("max");
    await redeemInvite(testDb.db, { token });
    await expect(redeemInvite(testDb.db, { token })).rejects.toMatchObject({ code: "invalid_invite" });
    expect(await findOpenInvite(testDb.db, token)).toBeNull();
  });

  it("creates exactly one account when redeemed twice at the same moment", async () => {
    const { family, token } = await kidInvite("eli");
    const results = await Promise.allSettled([
      redeemInvite(testDb.db, { token }),
      redeemInvite(testDb.db, { token }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const members = await testDb.db.select().from(users).where(eq(users.familyId, family.id));
    expect(members).toHaveLength(1);
  });

  it("rejects an expired invite", async () => {
    const { token } = await kidInvite("ivy");
    await testDb.db
      .update(invites)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(invites.tokenHash, hashInviteToken(token)));
    await expect(redeemInvite(testDb.db, { token })).rejects.toMatchObject({ code: "invalid_invite" });
  });

  it("requires a real email for parents and leaves the invite unused on failure", async () => {
    const family = await createFamily(testDb.db);
    const { token } = await createInvite(testDb.db, {
      familyId: family.id,
      createdBy: null,
      role: "parent",
      handle: "dad",
      displayName: "Dad",
      ttlHours: 1,
      grantsAdmin: true,
    });

    await expect(redeemInvite(testDb.db, { token })).rejects.toMatchObject({ code: "email_required" });
    await expect(
      redeemInvite(testDb.db, { token, email: `x@${NO_EMAIL_DOMAIN}` }),
    ).rejects.toMatchObject({ code: "email_required" });
    // The failed attempts rolled back, so the invite still works.
    expect(await findOpenInvite(testDb.db, token)).not.toBeNull();

    const { userId } = await redeemInvite(testDb.db, { token, email: " Dad@Example.com " });
    const [user] = await testDb.db.select().from(users).where(eq(users.id, userId));
    expect(user).toMatchObject({ email: "dad@example.com", role: "parent", isAdmin: true });
  });

  it("rejects an email that another account uses", async () => {
    const family = await createFamily(testDb.db);
    const make = (handle: string) =>
      createInvite(testDb.db, {
        familyId: family.id,
        createdBy: null,
        role: "parent",
        handle,
        displayName: handle,
        ttlHours: 1,
      });
    await redeemInvite(testDb.db, { token: (await make("pa")).token, email: "same@example.com" });
    await expect(
      redeemInvite(testDb.db, { token: (await make("ma")).token, email: "same@example.com" }),
    ).rejects.toMatchObject({ code: "email_taken" });
  });
});

describe("database guarantees", () => {
  it("never lets a non-parent be an admin", async () => {
    const family = await createFamily(testDb.db);
    await expect(
      testDb.db.insert(users).values({
        familyId: family.id,
        handle: "kidadmin",
        displayName: "K",
        email: "k@example.com",
        role: "kid",
        isAdmin: true,
      }),
    ).rejects.toThrow();
  });

  it("treats handles case-insensitively within a family", async () => {
    const family = await createFamily(testDb.db);
    await expect(
      testDb.db
        .insert(familyHandles)
        .values({ familyId: family.id, handle: "SAGE", ownerKind: "user", ownerId: family.id }),
    ).rejects.toThrow();
  });

  it("generates time-ordered UUIDv7 ids", async () => {
    const a = await createFamily(testDb.db, "A");
    const b = await createFamily(testDb.db, "B");
    expect(a.id[14]).toBe("7"); // version nibble
    expect(a.id < b.id).toBe(true);
  });
});
