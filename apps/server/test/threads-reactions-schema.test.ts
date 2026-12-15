/**
 * Database guarantees for reply threads and reactions (migration 0005): the
 * reaction kind/payload checks, one-of-each-reaction uniqueness, and that a
 * root message can't be deleted out from under its replies.
 *
 * These hold even if service code has a bug, so they're tested directly
 * against the database rather than through the HTTP app.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conversations, messageReactions, messages, threadFollowers, users } from "../src/db/schema/index.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** A family with one member, one group and one visible message from that member. */
async function setup() {
  const family = await createFamily(testDb.db);
  const [mom] = await testDb.db
    .insert(users)
    .values({ familyId: family.id, handle: "mom", displayName: "Mom", email: `${randomUUID()}@example.com`, role: "parent" })
    .returning();
  const [conversation] = await testDb.db
    .insert(conversations)
    .values({ familyId: family.id, kind: "group", title: "Family" })
    .returning();
  if (!mom || !conversation) throw new Error("setup failed");
  const [root] = await testDb.db
    .insert(messages)
    .values({
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: "user",
      senderUserId: mom.id,
      body: "dinner at 6?",
      audience: [mom.id],
    })
    .returning();
  if (!root) throw new Error("setup failed");
  return { family, mom, conversation, root };
}

/** Postgres error code of a rejected query (drizzle wraps the driver error in `cause`). */
async function pgErrorCode(query: Promise<unknown>): Promise<string | undefined> {
  try {
    await query;
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return cause?.code ?? (error as { code?: string }).code;
  }
  return undefined;
}

/** SQLSTATE codes asserted below. */
const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

describe("message_reactions", () => {
  it("stores a unicode reaction", async () => {
    const { family, mom, root } = await setup();
    const [row] = await testDb.db
      .insert(messageReactions)
      .values({ familyId: family.id, messageId: root.id, userId: mom.id, kind: "unicode", emoji: "👍" })
      .returning();
    expect(row).toMatchObject({ kind: "unicode", emoji: "👍", customEmojiId: null });
  });

  it("rejects a unicode reaction without an emoji", async () => {
    const { family, mom, root } = await setup();
    const code = await pgErrorCode(
      testDb.db.insert(messageReactions).values({ familyId: family.id, messageId: root.id, userId: mom.id, kind: "unicode" }),
    );
    expect(code).toBe(CHECK_VIOLATION);
  });

  it("rejects a unicode reaction that also names a custom emoji", async () => {
    const { family, mom, root } = await setup();
    const code = await pgErrorCode(
      testDb.db.insert(messageReactions).values({
        familyId: family.id,
        messageId: root.id,
        userId: mom.id,
        kind: "unicode",
        emoji: "👍",
        customEmojiId: randomUUID(),
      }),
    );
    expect(code).toBe(CHECK_VIOLATION);
  });

  it("allows each reaction once per member per message, and several different ones", async () => {
    const { family, mom, root } = await setup();
    const values = { familyId: family.id, messageId: root.id, userId: mom.id, kind: "unicode" as const };
    await testDb.db.insert(messageReactions).values({ ...values, emoji: "👍" });
    await testDb.db.insert(messageReactions).values({ ...values, emoji: "🎉" });
    expect(await pgErrorCode(testDb.db.insert(messageReactions).values({ ...values, emoji: "👍" }))).toBe(
      UNIQUE_VIOLATION,
    );
    // The idempotent "add" the service will use.
    const again = await testDb.db
      .insert(messageReactions)
      .values({ ...values, emoji: "👍" })
      .onConflictDoNothing()
      .returning();
    expect(again).toEqual([]);
  });
});

describe("reply threads", () => {
  it("won't delete a root message that still has replies", async () => {
    const { family, mom, conversation, root } = await setup();
    await testDb.db.insert(messages).values({
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: "user",
      senderUserId: mom.id,
      body: "yes",
      audience: [mom.id],
      parentMessageId: root.id,
    });
    expect(await pgErrorCode(testDb.db.delete(messages).where(eq(messages.id, root.id)))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
  });

  it("removes a thread's replies and followers with its conversation", async () => {
    const { family, mom, conversation, root } = await setup();
    await testDb.db.insert(messages).values({
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: "user",
      senderUserId: mom.id,
      body: "yes",
      audience: [mom.id],
      parentMessageId: root.id,
    });
    await testDb.db.insert(threadFollowers).values({ rootMessageId: root.id, userId: mom.id, familyId: family.id });
    await testDb.db.delete(conversations).where(eq(conversations.id, conversation.id));
    expect(await testDb.db.select().from(messages).where(eq(messages.conversationId, conversation.id))).toEqual([]);
    expect(await testDb.db.select().from(threadFollowers).where(eq(threadFollowers.rootMessageId, root.id))).toEqual([]);
  });
});
