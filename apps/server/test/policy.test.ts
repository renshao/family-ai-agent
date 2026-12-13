/**
 * Policy service (src/policy/service.ts): default assignment on invite
 * redemption and backfill, fail-safe loading, validated parent edits, and the
 * effective policy of a conversation's current members.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_KID_DOMAIN_ALLOWLIST, defaultPolicyConfig, type Role } from "@family-ai/shared";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conversationMembers, conversations, policies, users } from "../src/db/schema/index.ts";
import { createInvite, redeemInvite } from "../src/invites/service.ts";
import {
  assignDefaultPolicy,
  assignMissingPolicies,
  effectivePolicyForConversation,
  loadMemberPolicy,
  updateMemberPolicy,
} from "../src/policy/service.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** Inserts a member directly, by default with their role's default policy. */
async function member(familyId: string, role: Role, opts: { admin?: boolean; policy?: boolean } = {}) {
  const handle = `${role}${randomUUID().slice(0, 8)}`;
  const [row] = await testDb.db
    .insert(users)
    .values({
      familyId,
      handle,
      displayName: handle,
      email: `${randomUUID()}@example.com`,
      role,
      isAdmin: opts.admin ?? false,
    })
    .returning();
  if (!row) throw new Error("no user");
  if (opts.policy !== false) await assignDefaultPolicy(testDb.db, { familyId, userId: row.id, role });
  return row;
}

/** Overwrites a member's stored policy JSON directly, bypassing validation. */
async function storeRawConfig(userId: string, config: unknown) {
  const [user] = await testDb.db.select({ policyId: users.policyId }).from(users).where(eq(users.id, userId));
  await testDb.db
    .update(policies)
    .set({ config })
    .where(eq(policies.id, user!.policyId!));
}

describe("default policy assignment", () => {
  it("gives a member redeeming an invite their own copy of the role default", async () => {
    const family = await createFamily(testDb.db);
    const { token } = await createInvite(testDb.db, {
      familyId: family.id,
      createdBy: null,
      role: "kid",
      handle: "mia",
      displayName: "Mia",
      ttlHours: 1,
    });
    const { userId } = await redeemInvite(testDb.db, { token });

    const [row] = await testDb.db
      .select({ name: policies.name, config: policies.config, familyId: policies.familyId, version: policies.version })
      .from(users)
      .innerJoin(policies, eq(policies.id, users.policyId))
      .where(eq(users.id, userId));
    expect(row).toEqual({ name: "Kid default", config: defaultPolicyConfig("kid"), familyId: family.id, version: 1 });
  });

  it("backfills members without a policy, once, even when run concurrently", async () => {
    const family = await createFamily(testDb.db);
    const teen = await member(family.id, "teen", { policy: false });
    const parent = await member(family.id, "parent", { policy: false });

    const [first, second] = await Promise.all([assignMissingPolicies(testDb.db), assignMissingPolicies(testDb.db)]);
    expect((first ?? 0) + (second ?? 0)).toBeGreaterThanOrEqual(2);
    expect(await assignMissingPolicies(testDb.db)).toBe(0);

    const rows = await testDb.db.select().from(policies).where(eq(policies.familyId, family.id));
    expect(rows.map((r) => r.name).sort()).toEqual(["Parent default", "Teen default"]);
    expect((await loadMemberPolicy(testDb.db, { familyId: family.id, userId: teen.id })).usingRoleDefault).toBe(false);
    expect((await loadMemberPolicy(testDb.db, { familyId: family.id, userId: parent.id })).name).toBe("Parent default");
  });
});

describe("loadMemberPolicy", () => {
  it("returns a valid stored policy", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const custom = defaultPolicyConfig("kid");
    custom.access.dailyTurnLimit = 12;
    await storeRawConfig(kid.id, custom);

    const loaded = await loadMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id });
    expect(loaded).toMatchObject({ role: "kid", usingRoleDefault: false, name: "Kid default", version: 1 });
    expect(loaded.config.access.dailyTurnLimit).toBe(12);
  });

  it("falls back to the role default for corrupted JSON", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    await storeRawConfig(kid.id, { schemaVersion: 99, nonsense: true });

    const loaded = await loadMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id });
    expect(loaded.usingRoleDefault).toBe(true);
    expect(loaded.config).toEqual(defaultPolicyConfig("kid"));
  });

  it("falls back to the role default when the stored policy breaks a hard floor", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const unsafe = defaultPolicyConfig("kid");
    unsafe.tools.webSearch = "open";
    await storeRawConfig(kid.id, unsafe);

    const loaded = await loadMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id });
    expect(loaded.usingRoleDefault).toBe(true);
    expect(loaded.config.tools.webSearch).toBe("allowlist");
  });

  it("falls back when the member has no policy, or one from another family", async () => {
    const family = await createFamily(testDb.db);
    const other = await createFamily(testDb.db);
    const kid = await member(family.id, "kid", { policy: false });
    expect((await loadMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id })).usingRoleDefault).toBe(true);

    const [foreign] = await testDb.db
      .insert(policies)
      .values({ familyId: other.id, name: "Foreign", config: defaultPolicyConfig("parent") })
      .returning();
    await testDb.db.update(users).set({ policyId: foreign!.id }).where(eq(users.id, kid.id));
    const loaded = await loadMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id });
    expect(loaded.usingRoleDefault).toBe(true);
    expect(loaded.config).toEqual(defaultPolicyConfig("kid"));
  });

  it("does not find a member of another family", async () => {
    const family = await createFamily(testDb.db);
    const other = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    await expect(loadMemberPolicy(testDb.db, { familyId: other.id, userId: kid.id })).rejects.toMatchObject({
      code: "member_not_found",
    });
  });
});

describe("updateMemberPolicy", () => {
  /** A family with an admin parent, a plain parent, a teen and a kid. */
  async function setup() {
    const family = await createFamily(testDb.db);
    return {
      family,
      admin: await member(family.id, "parent", { admin: true }),
      parent: await member(family.id, "parent"),
      teen: await member(family.id, "teen"),
      kid: await member(family.id, "kid"),
    };
  }

  it("saves a valid config and bumps the version", async () => {
    const { family, admin, kid } = await setup();
    const config = defaultPolicyConfig("kid");
    config.access.dailyTurnLimit = 5;
    const saved = await updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config, actorId: admin.id });
    expect(saved).toMatchObject({ version: 2, usingRoleDefault: false });
    expect(saved.config.access.dailyTurnLimit).toBe(5);

    const again = await updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config, actorId: admin.id });
    expect(again.version).toBe(3);
  });

  it("rejects floor violations for kids and teens, with issues", async () => {
    const { family, admin, kid, teen } = await setup();
    const kidConfig = defaultPolicyConfig("kid");
    kidConfig.tools.calendar = "write";
    await expect(
      updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config: kidConfig, actorId: admin.id }),
    ).rejects.toMatchObject({ code: "invalid_policy", issues: [{ path: ["tools", "calendar"] }] });

    const teenConfig = defaultPolicyConfig("teen");
    teenConfig.content.categories.selfHarm = "allow";
    teenConfig.tools.webSearch = "open";
    await expect(
      updateMemberPolicy(testDb.db, { familyId: family.id, userId: teen.id, config: teenConfig, actorId: admin.id }),
    ).rejects.toMatchObject({ code: "invalid_policy" });

    // Nothing was saved.
    expect((await loadMemberPolicy(testDb.db, { familyId: family.id, userId: teen.id })).version).toBe(1);
  });

  it("allows the same settings for a parent", async () => {
    const { family, admin, parent } = await setup();
    const config = defaultPolicyConfig("parent");
    config.content.categories.selfHarm = "allow";
    config.tools.webSearch = "open";
    const saved = await updateMemberPolicy(testDb.db, { familyId: family.id, userId: parent.id, config, actorId: admin.id });
    expect(saved.config.content.categories.selfHarm).toBe("allow");
  });

  it("rejects malformed configs", async () => {
    const { family, admin, kid } = await setup();
    await expect(
      updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config: { nope: 1 }, actorId: admin.id }),
    ).rejects.toMatchObject({ code: "invalid_policy" });
  });

  it("only lets an admin of the same family edit", async () => {
    const { family, parent, kid } = await setup();
    const other = await setup();
    const config = defaultPolicyConfig("kid");
    await expect(
      updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config, actorId: parent.id }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      updateMemberPolicy(testDb.db, { familyId: family.id, userId: kid.id, config, actorId: other.admin.id }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // An admin acting in their own family can't reach another family's member.
    await expect(
      updateMemberPolicy(testDb.db, { familyId: other.family.id, userId: kid.id, config, actorId: other.admin.id }),
    ).rejects.toMatchObject({ code: "member_not_found" });
  });

  it("creates a policy for a member who has none", async () => {
    const { family, admin } = await setup();
    const kid = await member(family.id, "kid", { policy: false });
    const saved = await updateMemberPolicy(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      config: defaultPolicyConfig("kid"),
      actorId: admin.id,
    });
    expect(saved.policyId).not.toBeNull();
    expect(saved.usingRoleDefault).toBe(false);
  });
});

describe("effectivePolicyForConversation", () => {
  /** A family with a parent, a teen and a kid in one group conversation. */
  async function setup() {
    const family = await createFamily(testDb.db);
    const parent = await member(family.id, "parent", { admin: true });
    const teen = await member(family.id, "teen");
    const kid = await member(family.id, "kid");
    const [conversation] = await testDb.db
      .insert(conversations)
      .values({ familyId: family.id, kind: "group", title: "Family", createdBy: parent.id })
      .returning();
    await testDb.db.insert(conversationMembers).values(
      [parent, teen, kid].map((m) => ({ conversationId: conversation!.id, userId: m.id, familyId: family.id })),
    );
    return { family, parent, teen, kid, conversation: conversation! };
  }

  it("merges everyone present, with access from the triggering member", async () => {
    const { family, parent, teen, kid, conversation } = await setup();
    const effective = await effectivePolicyForConversation(testDb.db, {
      familyId: family.id,
      conversationId: conversation.id,
      triggeringUserId: parent.id,
    });
    expect(effective.strictestRole).toBe("kid");
    expect([...effective.memberIds].sort()).toEqual([parent.id, teen.id, kid.id].sort());
    expect(effective.triggeredByUserId).toBe(parent.id);
    expect(effective.access).toEqual(defaultPolicyConfig("parent").access);
    expect(effective.tools.webSearch).toBe("allowlist");
    expect(effective.tools.domainAllowlist).toEqual([...DEFAULT_KID_DOMAIN_ALLOWLIST].sort());
    expect(effective.behavior.readingLevel).toBe("child");
    expect(effective.behavior.streamReplies).toBe(false);
  });

  it("excludes members who left", async () => {
    const { family, parent, teen, kid, conversation } = await setup();
    await testDb.db
      .update(conversationMembers)
      .set({ leftAt: sql`now()` })
      .where(and(eq(conversationMembers.conversationId, conversation.id), eq(conversationMembers.userId, kid.id)));

    const effective = await effectivePolicyForConversation(testDb.db, {
      familyId: family.id,
      conversationId: conversation.id,
      triggeringUserId: teen.id,
    });
    expect(effective.strictestRole).toBe("teen");
    expect([...effective.memberIds].sort()).toEqual([parent.id, teen.id].sort());
    expect(effective.tools.webSearch).toBe("safe");
    expect(effective.tools.calendar).toBe("propose");
    expect(effective.access).toEqual(defaultPolicyConfig("teen").access);

    // A member who left can no longer trigger the agent here.
    await expect(
      effectivePolicyForConversation(testDb.db, {
        familyId: family.id,
        conversationId: conversation.id,
        triggeringUserId: kid.id,
      }),
    ).rejects.toMatchObject({ code: "not_in_conversation" });
  });

  it("uses a member's role default when their stored policy is corrupted", async () => {
    const { family, parent, kid, conversation } = await setup();
    await storeRawConfig(kid.id, "garbage");
    const effective = await effectivePolicyForConversation(testDb.db, {
      familyId: family.id,
      conversationId: conversation.id,
      triggeringUserId: parent.id,
    });
    expect(effective.content.categories.selfHarm).toBe("block");
    expect(effective.tools.calendar).toBe("read");
  });

  it("is scoped to the family", async () => {
    const { parent, conversation } = await setup();
    const other = await createFamily(testDb.db);
    await expect(
      effectivePolicyForConversation(testDb.db, {
        familyId: other.id,
        conversationId: conversation.id,
        triggeringUserId: parent.id,
      }),
    ).rejects.toMatchObject({ code: "not_in_conversation" });
  });
});
