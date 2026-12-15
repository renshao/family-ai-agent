/**
 * Chat basics end to end through the HTTP app (build step 1): agent DMs,
 * groups and membership, posting with mentions and audience, family
 * isolation, hiding, pagination, unread counts, the agent-loop hook, and the
 * seams for agent/system messages.
 */
import type {
  ChatMessage,
  ConversationListResponse,
  ConversationSummary,
  DirectoryResponse,
  MessagePage,
  RealtimeEvent,
} from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { ensureAgentDm } from "../src/chat/conversations.ts";
import { postMessage, updateMessage } from "../src/chat/messages.ts";
import { createChatServices, type ChatServices } from "../src/chat/services.ts";
import type { ConversationRow, StoredMessage } from "../src/chat/types.ts";
import { agents, conversationMembers, conversations, messageMentions, messages } from "../src/db/schema/index.ts";
import { RealtimeHub, type RealtimeSocket } from "../src/realtime/hub.ts";
import {
  createFamily,
  createTestDatabase,
  joinFamily,
  recordingMailer,
  sendRequest,
  testConfig,
  type TestDatabase,
} from "./helpers.ts";

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
let chat: ChatServices;
let hub: RealtimeHub;
/** Every call of the onUserMessage hook, in order. */
const hookCalls: Array<{ message: StoredMessage; conversation: ConversationRow }> = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  hub = new RealtimeHub();
  chat = createChatServices({
    db: testDb.db,
    config,
    hub,
    pushSend: null,
    onUserMessage: (message, conversation) => {
      hookCalls.push({ message, conversation });
    },
  });
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, chat });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Unique suffix so parent emails never collide across tests. */
let counter = 0;

/** A family with two parents, a kid, and the agent `sage`. */
async function setupFamily() {
  counter += 1;
  const family = await createFamily(testDb.db);
  const [agent] = await testDb.db.select().from(agents).where(eq(agents.familyId, family.id));
  const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", email: `mom${counter}@example.com` });
  const dad = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "dad", email: `dad${counter}@example.com` });
  const mia = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia" });
  return { family, agent: agent!, mom, dad, mia };
}

/** Calls the API as `cookie` and returns status and parsed JSON. */
async function call<T = unknown>(cookie: string, path: string, init: { method?: string; json?: unknown } = {}) {
  const response = await sendRequest(app, path, { ...init, cookie });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Creates a group as `cookie`. */
async function createGroup(cookie: string, title: string, memberIds: string[]) {
  const { status, body } = await call<ConversationSummary>(cookie, "/api/conversations", {
    json: { title, memberIds },
  });
  expect(status).toBe(201);
  return body;
}

/** Posts a message as `cookie`. */
async function post(cookie: string, conversationId: string, body: string) {
  return call<ChatMessage>(cookie, `/api/conversations/${conversationId}/messages`, { json: { body } });
}

/** A fake socket that records the events it receives. */
function fakeSocket(): RealtimeSocket & { events: RealtimeEvent[] } {
  const events: RealtimeEvent[] = [];
  return {
    events,
    readyState: 1,
    send: (data) => events.push(JSON.parse(data) as RealtimeEvent),
    ping: () => {},
    close: () => {},
    terminate: () => {},
  };
}

describe("agent DM", () => {
  it("is created on first list, pinned first, and never duplicated", async () => {
    const { mom, agent } = await setupFamily();
    const first = await call<ConversationListResponse>(mom.cookie, "/api/conversations");
    expect(first.status).toBe(200);
    expect(first.body.conversations[0]).toMatchObject({ kind: "agent_dm", memberIds: [mom.userId], agentMode: "always" });

    // Concurrent creation (two devices opening the app at once) stays single.
    const [family] = await testDb.db.select().from(conversations).where(eq(conversations.id, first.body.conversations[0]!.id));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureAgentDm(testDb.db, { id: mom.userId, familyId: family!.familyId })),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);

    const again = await call<ConversationListResponse>(mom.cookie, "/api/conversations");
    expect(again.body.conversations.filter((c) => c.kind === "agent_dm")).toHaveLength(1);
    expect(agent.handle).toBe("sage");
  });

  it("cannot be left or given extra members", async () => {
    const { mom, dad } = await setupFamily();
    const list = await call<ConversationListResponse>(mom.cookie, "/api/conversations");
    const dm = list.body.conversations[0]!;
    expect((await call(mom.cookie, `/api/conversations/${dm.id}/members/${mom.userId}`, { method: "DELETE" })).status).toBe(400);
    expect((await call(mom.cookie, `/api/conversations/${dm.id}/members`, { json: { userIds: [dad.userId] } })).status).toBe(400);
    // And dad cannot see mom's DM at all.
    expect((await call(dad.cookie, `/api/conversations/${dm.id}`)).status).toBe(404);
  });
});

describe("groups and membership", () => {
  it("creates a group with the creator as member", async () => {
    const { mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Dinner", [mia.userId]);
    expect(group).toMatchObject({ kind: "group", title: "Dinner", agentMode: "mention", unreadCount: 0 });
    expect(group.memberIds.sort()).toEqual([mom.userId, mia.userId].sort());

    const miaList = await call<ConversationListResponse>(mia.cookie, "/api/conversations");
    expect(miaList.body.conversations.map((c) => c.id)).toContain(group.id);
  });

  it("denies non-members everything, as not found", async () => {
    const { mom, dad, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Parents only", [dad.userId]);
    expect((await call(mia.cookie, `/api/conversations/${group.id}`)).status).toBe(404);
    expect((await call(mia.cookie, `/api/conversations/${group.id}/messages`)).status).toBe(404);
    expect((await post(mia.cookie, group.id, "let me in")).status).toBe(404);
    expect((await call(mia.cookie, `/api/conversations/${group.id}/members`, { json: { userIds: [mia.userId] } })).status).toBe(404);
  });

  it("only lets parents remove others; anyone can leave, and the row stays", async () => {
    const { mom, dad, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Weekend", [dad.userId, mia.userId]);

    expect((await call(mia.cookie, `/api/conversations/${group.id}/members/${dad.userId}`, { method: "DELETE" })).status).toBe(403);
    expect((await call(mia.cookie, `/api/conversations/${group.id}/members/${mia.userId}`, { method: "DELETE" })).status).toBe(204);

    // Mia has left: no more access.
    expect((await call(mia.cookie, `/api/conversations/${group.id}/messages`)).status).toBe(404);
    const [row] = await testDb.db
      .select()
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, group.id), eq(conversationMembers.userId, mia.userId)));
    expect(row?.leftAt).toBeInstanceOf(Date);

    // A parent removes dad; then re-adds mia.
    expect((await call(mom.cookie, `/api/conversations/${group.id}/members/${dad.userId}`, { method: "DELETE" })).status).toBe(204);
    const readded = await call<ConversationSummary>(mom.cookie, `/api/conversations/${group.id}/members`, {
      json: { userIds: [mia.userId] },
    });
    expect(readded.body.memberIds.sort()).toEqual([mom.userId, mia.userId].sort());
  });

  it("renames groups and changes agent mode", async () => {
    const { mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Old", [mia.userId]);
    const updated = await call<ConversationSummary>(mia.cookie, `/api/conversations/${group.id}`, {
      method: "PATCH",
      json: { title: "New", agentMode: "always" },
    });
    expect(updated.body).toMatchObject({ title: "New", agentMode: "always" });
  });

  it("validates input", async () => {
    const { mom } = await setupFamily();
    expect((await call(mom.cookie, "/api/conversations", { json: { title: "" } })).status).toBe(400);
    expect((await call(mom.cookie, "/api/conversations/not-a-uuid")).status).toBe(404);
    expect((await call(mom.cookie, "/api/conversations", { json: { title: "x", memberIds: ["nope"] } })).status).toBe(400);
  });
});

describe("family isolation", () => {
  it("never lets one family see, post in, or add from another", async () => {
    const x = await setupFamily();
    const y = await setupFamily();
    const group = await createGroup(x.mom.cookie, "X family", [x.mia.userId]);
    await post(x.mom.cookie, group.id, "private to X");

    expect((await call(y.mom.cookie, `/api/conversations/${group.id}`)).status).toBe(404);
    expect((await call(y.mom.cookie, `/api/conversations/${group.id}/messages`)).status).toBe(404);
    expect((await post(y.mom.cookie, group.id, "hi from Y")).status).toBe(404);

    // Cannot pull a child from another family into your group.
    expect((await call(y.mom.cookie, "/api/conversations", { json: { title: "grab", memberIds: [x.mia.userId] } })).status).toBe(400);

    // The directory lists only your own family (plus its agent).
    const directory = await call<DirectoryResponse>(y.mom.cookie, "/api/directory");
    const ids = directory.body.entries.map((e) => e.id);
    expect(ids).not.toContain(x.mia.userId);
    expect(ids).toContain(y.mia.userId);
    expect(directory.body.entries.filter((e) => e.kind === "agent")).toHaveLength(1);

    // Mentioning another family's member by token does not create a mention.
    const sneaky = await post(y.mom.cookie, (await createGroup(y.mom.cookie, "Y", [])).id, `<@${x.mia.userId}> hi`);
    expect(sneaky.body.body).toBe("@? hi");
    expect(sneaky.body.mentions).toEqual([]);
  });
});

describe("posting", () => {
  it("resolves @handles to tokens and mention rows, and stamps the audience", async () => {
    const { mom, dad, mia, agent } = await setupFamily();
    const group = await createGroup(mom.cookie, "Plans", [dad.userId, mia.userId]);
    const before = hookCalls.length;

    const { status, body } = await post(mom.cookie, group.id, "@sage what should @Mia eat? cc @nobody");
    expect(status).toBe(201);
    expect(body.body).toBe(`<@${agent.id}> what should <@${mia.userId}> eat? cc @nobody`);
    expect(body.mentions).toEqual([
      { kind: "agent", id: agent.id },
      { kind: "user", id: mia.userId },
    ]);

    const [row] = await testDb.db.select().from(messages).where(eq(messages.id, body.id));
    expect(row!.audience.sort()).toEqual([mom.userId, dad.userId, mia.userId].sort());
    const mentionRows = await testDb.db.select().from(messageMentions).where(eq(messageMentions.messageId, body.id));
    expect(mentionRows).toHaveLength(2);

    // The conversation moved to the top of everyone's list.
    const [conversation] = await testDb.db.select().from(conversations).where(eq(conversations.id, group.id));
    expect(conversation!.lastMessageAt).toEqual(row!.createdAt);

    // The agent-loop hook fired with the stored message, after the POST.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const call0 = hookCalls.slice(before).find((c) => c.message.id === body.id);
    expect(call0?.message.mentions).toContainEqual({ kind: "agent", id: agent.id });
    expect(call0?.conversation.id).toBe(group.id);
  });

  it("excludes people who left from the audience", async () => {
    const { mom, dad, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Audience", [dad.userId, mia.userId]);
    await call(dad.cookie, `/api/conversations/${group.id}/members/${dad.userId}`, { method: "DELETE" });
    const { body } = await post(mom.cookie, group.id, "after dad left");
    const [row] = await testDb.db.select().from(messages).where(eq(messages.id, body.id));
    expect(row!.audience.sort()).toEqual([mom.userId, mia.userId].sort());
  });

  it("never fails the POST when the hook throws", async () => {
    const { mom } = await setupFamily();
    const original = chat.onUserMessage;
    chat.onUserMessage = () => {
      throw new Error("agent exploded");
    };
    try {
      const dm = (await call<ConversationListResponse>(mom.cookie, "/api/conversations")).body.conversations[0]!;
      expect((await post(mom.cookie, dm.id, "hello")).status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      chat.onUserMessage = original;
    }
  });

  it("rejects empty and oversized messages", async () => {
    const { mom } = await setupFamily();
    const dm = (await call<ConversationListResponse>(mom.cookie, "/api/conversations")).body.conversations[0]!;
    expect((await post(mom.cookie, dm.id, "   ")).status).toBe(400);
    expect((await post(mom.cookie, dm.id, "x".repeat(4001))).status).toBe(400);
  });
});

describe("history, hiding and unread", () => {
  it("paginates by id, oldest first within a page", async () => {
    const { mom } = await setupFamily();
    const group = await createGroup(mom.cookie, "Pages", []);
    for (let i = 1; i <= 5; i++) await post(mom.cookie, group.id, `m${i}`);

    const page1 = await call<MessagePage>(mom.cookie, `/api/conversations/${group.id}/messages?limit=2`);
    expect(page1.body.messages.map((m) => m.body)).toEqual(["m4", "m5"]);
    const page2 = await call<MessagePage>(
      mom.cookie,
      `/api/conversations/${group.id}/messages?limit=2&before=${page1.body.nextCursor}`,
    );
    expect(page2.body.messages.map((m) => m.body)).toEqual(["m2", "m3"]);
    const page3 = await call<MessagePage>(
      mom.cookie,
      `/api/conversations/${group.id}/messages?limit=2&before=${page2.body.nextCursor}`,
    );
    expect(page3.body.messages.map((m) => m.body)).toEqual(["m1"]);
    expect(page3.body.nextCursor).toBeNull();
  });

  it("lets authors hide their own messages, showing a placeholder", async () => {
    const { mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Hide", [mia.userId]);
    const { body: message } = await post(mia.cookie, group.id, "oops @mom");

    expect((await call(mom.cookie, `/api/conversations/${group.id}/messages/${message.id}`, { method: "DELETE" })).status).toBe(403);
    const hidden = await call<ChatMessage>(mia.cookie, `/api/conversations/${group.id}/messages/${message.id}`, {
      method: "DELETE",
    });
    expect(hidden.body).toMatchObject({ status: "deleted", body: null, mentions: [] });

    const page = await call<MessagePage>(mom.cookie, `/api/conversations/${group.id}/messages`);
    expect(page.body.messages[0]).toMatchObject({ id: message.id, status: "deleted", body: null });
    // The row is kept for the audit log.
    const [row] = await testDb.db.select().from(messages).where(eq(messages.id, message.id));
    expect(row!.body).toContain("oops");
  });

  it("counts unread visible messages from others and moves the read marker forward only", async () => {
    const { mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Unread", [mia.userId]);
    const sent: ChatMessage[] = [];
    for (const text of ["a", "b", "c"]) sent.push((await post(mom.cookie, group.id, text)).body);
    await post(mia.cookie, group.id, "my own");

    const unread = async (cookie: string) =>
      (await call<ConversationSummary>(cookie, `/api/conversations/${group.id}`)).body.unreadCount;
    expect(await unread(mia.cookie)).toBe(3);
    expect(await unread(mom.cookie)).toBe(1);

    expect((await call(mia.cookie, `/api/conversations/${group.id}/read`, { json: { messageId: sent[1]!.id } })).status).toBe(204);
    expect(await unread(mia.cookie)).toBe(1);
    // Moving backwards is ignored.
    await call(mia.cookie, `/api/conversations/${group.id}/read`, { json: { messageId: sent[0]!.id } });
    expect(await unread(mia.cookie)).toBe(1);

    // Hidden messages stop counting.
    await call(mom.cookie, `/api/conversations/${group.id}/messages/${sent[2]!.id}`, { method: "DELETE" });
    expect(await unread(mia.cookie)).toBe(0);
  });

  it("mutes per member", async () => {
    const { mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Mute", [mia.userId]);
    expect((await call(mia.cookie, `/api/conversations/${group.id}/mute`, { method: "PUT", json: { muted: true } })).status).toBe(204);
    expect((await call<ConversationSummary>(mia.cookie, `/api/conversations/${group.id}`)).body.muted).toBe(true);
    expect((await call<ConversationSummary>(mom.cookie, `/api/conversations/${group.id}`)).body.muted).toBe(false);
  });
});

describe("agent-loop seams and realtime", () => {
  it("posts a pending agent reply as a placeholder, then reveals it", async () => {
    const { family, mom, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Agent", [mia.userId]);
    const miaSocket = fakeSocket();
    hub.add(mia.userId, miaSocket);
    try {
      const pending = await postMessage(chat, {
        familyId: family.id,
        conversationId: group.id,
        senderKind: "agent",
        body: "Thinking about @mia…",
        status: "pending",
      });
      const created = miaSocket.events.find((e) => e.type === "message.created");
      expect(created).toMatchObject({ message: { id: pending.id, status: "pending", body: null, senderKind: "agent" } });

      // History shows the placeholder too.
      const page = await call<MessagePage>(mia.cookie, `/api/conversations/${group.id}/messages`);
      expect(page.body.messages.at(-1)).toMatchObject({ id: pending.id, body: null });

      await chat.realtime.publishToConversation(group.id, { type: "agent.typing", conversationId: group.id, parentMessageId: null, typing: true });
      expect(miaSocket.events.at(-1)).toEqual({ type: "agent.typing", conversationId: group.id, parentMessageId: null, typing: true });

      await updateMessage(chat, { familyId: family.id, messageId: pending.id, status: "visible", body: "Hi @mia!" });
      const updated = miaSocket.events.find((e) => e.type === "message.updated");
      expect(updated).toMatchObject({ message: { id: pending.id, status: "visible", body: `Hi <@${mia.userId}>!` } });
    } finally {
      hub.remove(miaSocket);
    }
  });

  it("refuses posting into another family's conversation through the seam", async () => {
    const x = await setupFamily();
    const y = await setupFamily();
    const group = await createGroup(x.mom.cookie, "X only", []);
    await expect(
      postMessage(chat, { familyId: y.family.id, conversationId: group.id, senderKind: "system", body: "nope" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("publishes only to current members", async () => {
    const { mom, dad, mia } = await setupFamily();
    const group = await createGroup(mom.cookie, "Live", [dad.userId, mia.userId]);
    const dadSocket = fakeSocket();
    const miaSocket = fakeSocket();
    hub.add(dad.userId, dadSocket);
    hub.add(mia.userId, miaSocket);
    try {
      await call(mia.cookie, `/api/conversations/${group.id}/members/${mia.userId}`, { method: "DELETE" });
      // Mia is told the conversation changed (so her client drops it)...
      expect(miaSocket.events).toContainEqual({ type: "conversation.updated", conversationId: group.id });
      const miaCount = miaSocket.events.length;

      await post(mom.cookie, group.id, "after mia left");
      // ...but receives nothing from it afterwards. Dad does.
      expect(miaSocket.events).toHaveLength(miaCount);
      expect(dadSocket.events.some((e) => e.type === "message.created" && e.message.body === "after mia left")).toBe(true);
    } finally {
      hub.remove(dadSocket);
      hub.remove(miaSocket);
    }
  });
});
