/**
 * Rolling summaries (src/agent/summarize.ts) and the pg-boss job queue
 * (src/jobs/queue.ts).
 */
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTEXT_MESSAGE_LIMIT } from "../src/agent/context.ts";
import { SUMMARY_TRIGGER_COUNT, summarizeConversation } from "../src/agent/summarize.ts";
import { conversationSummaries, conversations, messages, users } from "../src/db/schema/index.ts";
import { startJobs } from "../src/jobs/queue.ts";
import { fakeLlm } from "./fake-llm.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** A family, one parent and a DM conversation with `count` visible messages. */
async function conversationWith(count: number) {
  const family = await createFamily(testDb.db);
  const [mom] = await testDb.db
    .insert(users)
    .values({ familyId: family.id, handle: "mom", displayName: "Mom", email: `${randomUUID()}@example.com`, role: "parent" })
    .returning();
  const [conversation] = await testDb.db
    .insert(conversations)
    .values({ familyId: family.id, kind: "agent_dm" })
    .returning();
  if (!mom || !conversation) throw new Error("setup failed");
  for (let i = 0; i < count; i++) {
    await testDb.db.insert(messages).values({
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: i % 2 === 0 ? "user" : "agent",
      senderUserId: i % 2 === 0 ? mom.id : null,
      body: `message ${i}`,
      audience: [mom.id],
    });
  }
  return { family, conversation, mom };
}

describe("summarizeConversation", () => {
  it("does nothing until enough messages have accumulated", async () => {
    const { family, conversation } = await conversationWith(SUMMARY_TRIGGER_COUNT - 1);
    const llm = fakeLlm(() => "unused");
    const outcome = await summarizeConversation(testDb.db, llm, { familyId: family.id, conversationId: conversation.id });
    expect(outcome.status).toBe("not_needed");
    expect(llm.calls).toEqual([]);
  });

  it("folds everything but the newest verbatim window into a summary", async () => {
    const { family, conversation } = await conversationWith(SUMMARY_TRIGGER_COUNT);
    const llm = fakeLlm(() => "Mom planned dinner.");
    const outcome = await summarizeConversation(testDb.db, llm, { familyId: family.id, conversationId: conversation.id });
    expect(outcome).toMatchObject({ status: "summarized", covered: SUMMARY_TRIGGER_COUNT - CONTEXT_MESSAGE_LIMIT });

    const rows = await testDb.db
      .select()
      .from(conversationSummaries)
      .where(eq(conversationSummaries.conversationId, conversation.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.summary).toBe("Mom planned dinner.");

    // Running again right away finds no new backlog.
    const again = await summarizeConversation(testDb.db, llm, { familyId: family.id, conversationId: conversation.id });
    expect(again.status).toBe("not_needed");
  });

  it("ignores thread replies: summaries cover the main timeline only (PLAN.md §11)", async () => {
    // One short of the trigger count in the main timeline, plus many replies.
    const { family, conversation, mom } = await conversationWith(SUMMARY_TRIGGER_COUNT - 1);
    const [root] = await testDb.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.conversationId, conversation.id))
      .orderBy(asc(messages.id))
      .limit(1);
    for (let i = 0; i < SUMMARY_TRIGGER_COUNT; i++) {
      await testDb.db.insert(messages).values({
        familyId: family.id,
        conversationId: conversation.id,
        senderKind: "user",
        senderUserId: mom.id,
        body: `zzthreadreply ${i}`,
        audience: [mom.id],
        parentMessageId: root!.id,
      });
    }
    const llm = fakeLlm(() => "unused");
    const outcome = await summarizeConversation(testDb.db, llm, { familyId: family.id, conversationId: conversation.id });
    expect(outcome).toEqual({ status: "not_needed", pending: SUMMARY_TRIGGER_COUNT - 1 });

    // Once the main timeline is long enough, the transcript still has no replies.
    let transcript = "";
    await testDb.db.insert(messages).values({
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: "user",
      senderUserId: mom.id,
      body: "one more",
      audience: [mom.id],
    });
    const recording = fakeLlm((_model, prompt) => {
      transcript = prompt;
      return "Summary.";
    });
    const summarized = await summarizeConversation(testDb.db, recording, { familyId: family.id, conversationId: conversation.id });
    expect(summarized).toMatchObject({ status: "summarized", covered: SUMMARY_TRIGGER_COUNT - CONTEXT_MESSAGE_LIMIT });
    expect(transcript).toContain("message 0");
    expect(transcript).not.toContain("zzthreadreply");
  });

  it("throws on an empty model reply so the job is retried", async () => {
    const { family, conversation } = await conversationWith(SUMMARY_TRIGGER_COUNT);
    await expect(
      summarizeConversation(testDb.db, fakeLlm(() => "  "), { familyId: family.id, conversationId: conversation.id }),
    ).rejects.toThrow();
  });
});

describe("startJobs", () => {
  it("runs requested summary jobs through the handler", async () => {
    const seen: string[] = [];
    let resolve: () => void = () => {};
    const done = new Promise<void>((r) => (resolve = r));
    const jobs = await startJobs(testDb.url, {
      async summarize(job) {
        seen.push(job.conversationId);
        resolve();
      },
    });
    try {
      const conversationId = randomUUID();
      await jobs.requestSummary({ familyId: randomUUID(), conversationId });
      await done;
      expect(seen).toEqual([conversationId]);
    } finally {
      await jobs.stop();
    }
  });
});
