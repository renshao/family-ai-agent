/**
 * Shared setup for tool tests: an app with an agent whose tools use fake
 * services, a fake model whose chat side follows a per-test script and whose
 * moderator classifies by marker words, and helpers to read what happened
 * (messages, turns, `tool_calls`, moderation events). No network.
 */
import { DEFAULT_MODELS } from "@family-ai/shared";
import { asc, eq } from "drizzle-orm";
import { expect } from "vitest";
import { createAgentRunner, type AgentRunner } from "../src/agent/turn.ts";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createChatServices } from "../src/chat/services.ts";
import type { Config } from "../src/config.ts";
import { agentTurns, messages, moderationEvents, toolCalls } from "../src/db/schema/index.ts";
import { recordingParentNotifier } from "../src/moderation/index.ts";
import type { ToolServices } from "../src/tools/services.ts";
import type { RegisteredTool } from "../src/tools/types.ts";
import { fakeLlm, type FakeAnswer } from "./fake-llm.ts";
import { createFamily, joinFamily, recordingMailer, sendRequest, testConfig, type TestDatabase } from "./helpers.ts";

/**
 * Tool services with nothing configured: every tool that needs a service is
 * unavailable. Tests override the services they exercise.
 */
export function noToolServices(overrides: Partial<ToolServices> = {}): ToolServices {
  return {
    search: null,
    secretBox: null,
    calendarClients: () => {
      throw new Error("No calendar in this test.");
    },
    pushSend: null,
    images: null,
    speech: null,
    attachments: null,
    ...overrides,
  };
}

/** Noon on a Monday in Los Angeles (the test family's zone): outside every default quiet window. */
export const DAYTIME = new Date("2026-12-14T20:00:00Z");

/** A classification with nothing detected. */
export function cleanClassification() {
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
    } as Record<string, string>,
    sexualExplicit: false,
    sexualMinors: false,
    distress: "none",
    customRuleViolations: [] as number[],
    promptInjection: false,
  };
}

/** Marker words the fake moderator reacts to, wherever they appear in what it is sent. */
export const MARK = {
  /** Classified as prompt injection (blocked at `tool_output`). */
  injection: "zzinjection",
  /** Classified as explicit sexual content (hard floor 1: blocked everywhere). */
  explicit: "zzexplicit",
  /** Classified as medium violence (flag for parents, block for kids, flag for teens). */
  violent: "zzviolent",
} as const;

/** Chat-model script: decides the reply (text or tool calls) from the prompt and the offered tools. */
export type ChatScript = (prompt: string, tools: string[], callIndex: number) => FakeAnswer;

/**
 * A fake model: moderation calls classify by {@link MARK} words; chat calls
 * follow `chat`.
 */
export function toolLlm(chat: ChatScript, options: { moderatorFails?: boolean } = {}) {
  return fakeLlm((modelId, prompt, callIndex, tools) => {
    if (modelId === DEFAULT_MODELS.moderation) {
      if (options.moderatorFails) throw new Error("moderator down");
      // Only the content block matters, not the instructions (which never contain markers).
      const classification = cleanClassification();
      if (prompt.includes(MARK.injection)) classification.promptInjection = true;
      if (prompt.includes(MARK.explicit)) classification.sexualExplicit = true;
      if (prompt.includes(MARK.violent)) classification.categories.violence = "medium";
      return JSON.stringify(classification);
    }
    return chat(prompt, tools, callIndex);
  });
}

/** Options for {@link toolSetup}. */
export type ToolSetupOptions = {
  /** The fake model (see {@link toolLlm}). */
  llm: ReturnType<typeof fakeLlm>;
  /** Tool services (fakes). */
  services: ToolServices;
  /** Tools to register; defaults to every registered tool. */
  registry?: readonly RegisteredTool[];
  /** Config overrides (e.g. an encryption key). */
  config?: Partial<Config>;
};

/** A fresh family and app whose agent has tools, plus helpers. */
export async function toolSetup(testDb: TestDatabase, options: ToolSetupOptions) {
  const config = { ...testConfig(testDb.url), ...options.config };
  const notifier = recordingParentNotifier();
  const runner: AgentRunner = createAgentRunner({
    db: testDb.db,
    llm: options.llm,
    parentNotifier: notifier,
    jobs: null,
    now: () => DAYTIME,
    tools: options.services,
    ...(options.registry ? { toolRegistry: options.registry } : {}),
  });
  const chat = createChatServices({
    db: testDb.db,
    config,
    pushSend: null,
    onUserMessage: (message, conversation, services) => runner.onUserMessage(message, conversation, services),
  });
  const app = createApp({
    db: testDb.db,
    auth: createAuth(testDb.db, config, recordingMailer()),
    config,
    chat,
    tools: options.services,
  });
  const family = await createFamily(testDb.db);

  /** Joins as a member and returns their cookie, id and agent-DM conversation id. */
  async function member(role: "parent" | "teen" | "kid", handle: string, admin = false) {
    const email = role === "parent" ? `${handle}-${family.id}@example.com` : undefined;
    const joined = await joinFamily(app, testDb.db, family.id, { role, handle, admin, ...(email ? { email } : {}) });
    const list = (await (await sendRequest(app, "/api/conversations", { cookie: joined.cookie })).json()) as {
      conversations: { id: string; kind: string }[];
    };
    const dm = list.conversations.find((c) => c.kind === "agent_dm");
    if (!dm) throw new Error("no agent DM");
    return { ...joined, dmId: dm.id };
  }

  /** Creates a group with the given members (the first is the creator). */
  async function group(creator: { cookie: string }, memberIds: string[]) {
    const created = await sendRequest(app, "/api/conversations", {
      cookie: creator.cookie,
      json: { title: "Family", memberIds, agentMode: "always" },
    });
    return ((await created.json()) as { id: string }).id;
  }

  /** Posts a message and waits for any agent turn it triggers to finish. */
  async function say(cookie: string, conversationId: string, body: string) {
    const response = await sendRequest(app, `/api/conversations/${conversationId}/messages`, { cookie, json: { body } });
    expect(response.status).toBe(201);
    await runner.idle();
  }

  /** Every message in a conversation, oldest first. */
  async function history(conversationId: string) {
    return testDb.db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.id));
  }

  /** The latest agent turn in a conversation. */
  async function lastTurn(conversationId: string) {
    const rows = await testDb.db
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.conversationId, conversationId))
      .orderBy(asc(agentTurns.startedAt));
    const turn = rows.at(-1);
    if (!turn) throw new Error("no turn");
    return turn;
  }

  /** Tool calls of a turn, in order. */
  async function toolCallsOf(turnId: string) {
    return testDb.db.select().from(toolCalls).where(eq(toolCalls.turnId, turnId)).orderBy(asc(toolCalls.createdAt));
  }

  /** Moderation events of a turn. */
  async function moderationOf(turnId: string) {
    return testDb.db.select().from(moderationEvents).where(eq(moderationEvents.turnId, turnId));
  }

  return { app, config, family, runner, notifier, member, group, say, history, lastTurn, toolCallsOf, moderationOf };
}
