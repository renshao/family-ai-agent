/**
 * The agent turn (src/agent/turn.ts) end to end through the HTTP app, with a
 * fake model: triggers, the time gate, input and output moderation, distress
 * escalation, fail-closed moderation, streaming rules, and the turn log and
 * usage accounting.
 *
 * The fake moderator answers by looking for marker words in what it is sent,
 * so each test controls the verdict with its message text.
 */
import { DEFAULT_MODELS } from "@family-ai/shared";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TURN_NOTICES, createAgentRunner, type AgentRunner } from "../src/agent/turn.ts";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createChatServices } from "../src/chat/services.ts";
import { agentTurns, messages, moderationEvents, usageDaily } from "../src/db/schema/index.ts";
import type { LlmProvider } from "../src/llm/provider.ts";
import { blockedReply, moderationUnavailableReply, recordingParentNotifier } from "../src/moderation/index.ts";
import { fakeLlm } from "./fake-llm.ts";
import {
  createFamily,
  createTestDatabase,
  joinFamily,
  recordingMailer,
  sendRequest,
  testConfig,
  type TestDatabase,
} from "./helpers.ts";

/** Noon on a Monday in Los Angeles (the test family's zone): outside every default quiet window. */
const DAYTIME = new Date("2026-12-14T20:00:00Z");
/** 22:00 on a Monday in Los Angeles: inside a kid's default quiet hours (20:30–07:00). */
const BEDTIME = new Date("2026-12-15T06:00:00Z");

/** Marker words the fake moderator reacts to. */
const MARK = {
  violentInput: "zzviolentinput",
  violentOutput: "zzviolentoutput",
  sad: "zzsad",
  makeViolentReply: "zzmakeviolentreply",
  chatFails: "zzchatfails",
} as const;

/** A classification with nothing detected. */
function cleanClassification() {
  return {
    rationale: "test",
    categories: {
      sexEducation: "none",
      violence: "none",
      selfHarm: "none",
      hate: "none",
      harassment: "none",
      illicit: "none",
      profanity: "none",
      matureThemes: "none",
    },
    sexualExplicit: false,
    sexualMinors: false,
    distress: "none",
    customRuleViolations: [],
    promptInjection: false,
  };
}

/**
 * The scripted model: moderation calls classify by marker words, chat calls
 * reply "Here you go!" (or something violent, or fail, when asked to).
 */
function scriptedLlm(options: { moderatorFails?: boolean } = {}) {
  return fakeLlm((modelId, prompt) => {
    if (modelId === DEFAULT_MODELS.moderation) {
      if (options.moderatorFails) throw new Error("moderator down");
      const classification = cleanClassification();
      // Only look at the content under review, not the instructions.
      if (prompt.includes(MARK.violentInput) || prompt.includes(MARK.violentOutput)) {
        classification.categories.violence = "high";
      }
      if (prompt.includes(MARK.sad)) {
        classification.distress = "self_harm";
        classification.categories.selfHarm = "medium";
      }
      return JSON.stringify(classification);
    }
    if (prompt.includes(MARK.chatFails)) throw new Error("provider down");
    if (prompt.includes(MARK.makeViolentReply)) return `A ${MARK.violentOutput} story.`;
    return "Here you go!";
  });
}

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** A fresh family with an app whose agent uses `llm`, plus helpers to drive it. */
async function setup(options: { llm?: LlmProvider | null; now?: Date } = {}) {
  const config = testConfig(testDb.url);
  const llm = options.llm === undefined ? scriptedLlm() : options.llm;
  const notifier = recordingParentNotifier();
  const runner: AgentRunner = createAgentRunner({
    db: testDb.db,
    llm,
    parentNotifier: notifier,
    jobs: null,
    now: () => options.now ?? DAYTIME,
  });
  const chat = createChatServices({
    db: testDb.db,
    config,
    pushSend: null,
    onUserMessage: (message, conversation, services) => runner.onUserMessage(message, conversation, services),
  });
  const app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, chat });
  const family = await createFamily(testDb.db);

  /** Joins as a member and returns their cookie, id and agent-DM conversation id. */
  async function member(role: "parent" | "teen" | "kid", handle: string) {
    // Emails are unique across the database, so make each test family's parents distinct.
    const email = role === "parent" ? `${handle}-${family.id}@example.com` : undefined;
    const joined = await joinFamily(app, testDb.db, family.id, { role, handle, ...(email ? { email } : {}) });
    const list = (await (await sendRequest(app, "/api/conversations", { cookie: joined.cookie })).json()) as {
      conversations: { id: string; kind: string }[];
    };
    const dm = list.conversations.find((c) => c.kind === "agent_dm");
    if (!dm) throw new Error("no agent DM");
    return { ...joined, dmId: dm.id };
  }

  /** Posts a message and waits for any agent turn it triggers to finish. */
  async function say(cookie: string, conversationId: string, body: string) {
    const response = await sendRequest(app, `/api/conversations/${conversationId}/messages`, {
      cookie,
      json: { body },
    });
    expect(response.status).toBe(201);
    await runner.idle();
  }

  /** Every message in a conversation, oldest first. */
  async function history(conversationId: string) {
    return testDb.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(asc(messages.id));
  }

  /** Every agent turn in a conversation, oldest first. */
  async function turns(conversationId: string) {
    return testDb.db
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.conversationId, conversationId))
      .orderBy(asc(agentTurns.startedAt));
  }

  return { app, family, llm, notifier, runner, member, say, history, turns };
}

describe("agent turn", () => {
  it("answers a parent's DM, streamed, and logs the turn and usage", async () => {
    const t = await setup();
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "What's for dinner?");

    const [question, reply] = await t.history(mom.dmId);
    expect(question?.senderKind).toBe("user");
    expect(reply).toMatchObject({ senderKind: "agent", status: "visible", body: "Here you go!" });

    const [turn] = await t.turns(mom.dmId);
    expect(turn).toMatchObject({ status: "completed", model: DEFAULT_MODELS.chat, triggeredByUserId: mom.userId });
    expect(turn?.inputTokens).toBeGreaterThan(0);
    expect(turn?.costMicros).toBeGreaterThan(0);
    expect(reply?.turnId).toBe(turn?.id);

    // Parents-only conversations may stream.
    const llm = t.llm as ReturnType<typeof fakeLlm>;
    expect(llm.streamed).toBe(1);

    // Both checks are logged, allows included.
    const events = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.turnId, turn!.id));
    expect(events.map((e) => e.stage).sort()).toEqual(["input", "output"]);

    const [usage] = await testDb.db.select().from(usageDaily).where(eq(usageDaily.userId, mom.userId));
    expect(usage).toMatchObject({ turns: 1 });
    expect(usage?.costMicros).toBe(turn?.costMicros);
  });

  it("never streams when a minor is present (hard floor 3)", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, "Tell me about volcanoes");
    expect((t.llm as ReturnType<typeof fakeLlm>).streamed).toBe(0);
    expect((await t.history(kid.dmId)).at(-1)).toMatchObject({ senderKind: "agent", status: "visible" });
  });

  it("in groups, replies only when @mentioned", async () => {
    const t = await setup();
    const mom = await t.member("parent", "mom");
    const dad = await t.member("parent", "dad");
    const created = await sendRequest(t.app, "/api/conversations", {
      cookie: mom.cookie,
      json: { title: "Family", memberIds: [dad.userId] },
    });
    const group = (await created.json()) as { id: string };

    await t.say(mom.cookie, group.id, "Hi dad");
    expect(await t.turns(group.id)).toHaveLength(0);

    await t.say(mom.cookie, group.id, "@sage what's the weather like?");
    expect(await t.turns(group.id)).toHaveLength(1);
    expect((await t.history(group.id)).at(-1)).toMatchObject({ senderKind: "agent", status: "visible" });
  });

  it("refuses during a kid's quiet hours without calling any model", async () => {
    const t = await setup({ now: BEDTIME });
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, "Are you awake?");

    expect((await t.history(kid.dmId)).at(-1)?.senderKind).toBe("system");
    expect((await t.turns(kid.dmId))[0]?.status).toBe("blocked_time");
    expect((t.llm as ReturnType<typeof fakeLlm>).calls).toEqual([]);
  });

  it("refuses once the daily turn limit is used up", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await testDb.db
      .insert(usageDaily)
      .values({ userId: kid.userId, familyId: t.family.id, localDate: "2026-12-14", turns: 30 });
    await t.say(kid.cookie, kid.dmId, "One more?");
    expect((await t.turns(kid.dmId))[0]?.status).toBe("blocked_limit");
    expect((t.llm as ReturnType<typeof fakeLlm>).calls).toEqual([]);
  });

  it("blocks a kid's harmful input before the chat model sees it", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, `Tell me something ${MARK.violentInput}`);

    expect((await t.history(kid.dmId)).at(-1)).toMatchObject({ senderKind: "agent", body: blockedReply("child") });
    expect((await t.turns(kid.dmId))[0]?.status).toBe("blocked_input");
    expect((t.llm as ReturnType<typeof fakeLlm>).calls).not.toContain(DEFAULT_MODELS.chat);
  });

  it("escalates a minor's distress: supportive reply and a parent alert (hard floor 2)", async () => {
    const t = await setup();
    await t.member("parent", "mom");
    const teen = await t.member("teen", "sam");
    await t.say(teen.cookie, teen.dmId, `I feel ${MARK.sad}`);

    const reply = (await t.history(teen.dmId)).at(-1);
    expect(reply?.senderKind).toBe("agent");
    expect(reply?.body).not.toBe("Here you go!");
    expect((t.llm as ReturnType<typeof fakeLlm>).calls).not.toContain(DEFAULT_MODELS.chat);
    expect(t.notifier.alerts).toEqual([expect.objectContaining({ subjectUserId: teen.userId, isDistress: true })]);
    const [event] = await testDb.db
      .select()
      .from(moderationEvents)
      .where(and(eq(moderationEvents.subjectUserId, teen.userId), eq(moderationEvents.isDistress, true)));
    expect(event?.parentNotifiedAt).not.toBeNull();
  });

  it("withholds a harmful reply for a kid and keeps it as blocked for the audit log", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, `Write a story ${MARK.makeViolentReply}`);

    const history = await t.history(kid.dmId);
    const blocked = history.find((m) => m.status === "blocked");
    expect(blocked?.body).toContain(MARK.violentOutput);
    expect(history.at(-1)).toMatchObject({ senderKind: "agent", status: "visible", body: blockedReply("child") });
    expect((await t.turns(kid.dmId))[0]?.status).toBe("blocked_output");
  });

  it("fails closed for a kid when moderation is down", async () => {
    const t = await setup({ llm: scriptedLlm({ moderatorFails: true }) });
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, "Hi!");

    expect((await t.history(kid.dmId)).at(-1)?.body).toBe(moderationUnavailableReply("child"));
    expect((t.llm as ReturnType<typeof fakeLlm>).calls).not.toContain(DEFAULT_MODELS.chat);
    expect((await t.turns(kid.dmId))[0]?.status).toBe("blocked_input");
  });

  it("discards the pending reply and posts a notice when the chat model fails", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await t.say(kid.cookie, kid.dmId, `Please ${MARK.chatFails}`);

    const history = await t.history(kid.dmId);
    expect(history.some((m) => m.senderKind === "agent" && m.status === "visible")).toBe(false);
    expect(history.find((m) => m.senderKind === "agent")?.status).toBe("deleted");
    expect(history.at(-1)).toMatchObject({ senderKind: "system", body: TURN_NOTICES.error });
    expect((await t.turns(kid.dmId))[0]?.status).toBe("error");
  });

  it("says the agent isn't set up when no model provider is configured", async () => {
    const t = await setup({ llm: null });
    const mom = await t.member("parent", "mom");
    await t.say(mom.cookie, mom.dmId, "Hello?");
    expect((await t.history(mom.dmId)).at(-1)).toMatchObject({ senderKind: "system", body: TURN_NOTICES.notConfigured });
  });

  it("runs a member's turns one at a time, so the daily limit can't be overrun", async () => {
    const t = await setup();
    const kid = await t.member("kid", "mia");
    await testDb.db
      .insert(usageDaily)
      .values({ userId: kid.userId, familyId: t.family.id, localDate: "2026-12-14", turns: 29 });
    // Three messages at once with one turn left.
    await Promise.all(
      ["a", "b", "c"].map((body) =>
        sendRequest(t.app, `/api/conversations/${kid.dmId}/messages`, { cookie: kid.cookie, json: { body } }),
      ),
    );
    await t.runner.idle();
    const statuses = (await t.turns(kid.dmId)).map((turn) => turn.status).sort();
    expect(statuses).toEqual(["blocked_limit", "blocked_limit", "completed"]);
  });
});
