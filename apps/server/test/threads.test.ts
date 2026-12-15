/**
 * Reply threads end to end through the HTTP app (PLAN.md §11, build step 3):
 * posting replies, the one-level rule and other root checks, family and
 * membership isolation, the replies page, thread summaries (visible replies
 * only), the main timeline / preview / unread staying top-level, read
 * markers, realtime events, and that replies trigger the agent like
 * top-level messages.
 */
import type {
  ChatMessage,
  ConversationListResponse,
  ConversationSummary,
  MessagePage,
  RealtimeEvent,
  ThreadPage,
} from "@family-ai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shouldTriggerTurn } from "../src/agent/turn.ts";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { postMessage } from "../src/chat/messages.ts";
import { createChatServices, type ChatServices } from "../src/chat/services.ts";
import type { ConversationRow, StoredMessage } from "../src/chat/types.ts";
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
/** Every call of the onUserMessage hook (the agent loop's entry point). */
const hookCalls: StoredMessage[] = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  hub = new RealtimeHub();
  chat = createChatServices({
    db: testDb.db,
    config,
    hub,
    pushSend: null,
    onUserMessage: (message) => {
      hookCalls.push(message);
    },
  });
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, chat });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Unique suffix so parent emails never collide across tests. */
let counter = 0;

/**
 * A family (mom, dad, kid mia) with a group of mom and mia only (dad is in
 * the family but not the group), and one root message from mom.
 */
async function setup() {
  counter += 1;
  const family = await createFamily(testDb.db);
  const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", email: `mom${counter}@example.com` });
  const dad = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "dad", email: `dad${counter}@example.com` });
  const mia = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia" });
  const group = await call<ConversationSummary>(mom.cookie, "/api/conversations", {
    json: { title: "Mom & Mia", memberIds: [mia.userId] },
  });
  expect(group.status).toBe(201);
  const conversationId = group.body.id;
  const root = await post(mom.cookie, conversationId, "pizza tonight?");
  expect(root.status).toBe(201);
  return { family, mom, dad, mia, conversationId, root: root.body };
}

/** Calls the API as `cookie` and returns status and parsed JSON. */
async function call<T = unknown>(cookie: string, path: string, init: { method?: string; json?: unknown } = {}) {
  const response = await sendRequest(app, path, { ...init, cookie });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Posts a message (a reply when `parentMessageId` is given) as `cookie`. */
function post(cookie: string, conversationId: string, body: string, parentMessageId?: string) {
  return call<ChatMessage>(cookie, `/api/conversations/${conversationId}/messages`, {
    json: { body, ...(parentMessageId ? { parentMessageId } : {}) },
  });
}

/** A thread's root and replies, as `cookie`. */
function replies(cookie: string, conversationId: string, rootId: string, query = "") {
  return call<ThreadPage>(cookie, `/api/conversations/${conversationId}/messages/${rootId}/replies${query}`);
}

/** The newest page of the main timeline, as `cookie`. */
async function timeline(cookie: string, conversationId: string) {
  const page = await call<MessagePage>(cookie, `/api/conversations/${conversationId}/messages`);
  expect(page.status).toBe(200);
  return page.body.messages;
}

/** One conversation as listed for `cookie`. */
async function listed(cookie: string, conversationId: string) {
  const list = await call<ConversationListResponse>(cookie, "/api/conversations");
  return list.body.conversations.find((c) => c.id === conversationId)!;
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

describe("posting and reading replies", () => {
  it("keeps replies out of the main timeline and summarizes them on the root", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const first = await post(mia.cookie, conversationId, "yes please", root.id);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ parentMessageId: root.id, thread: null });
    await post(mom.cookie, conversationId, "pepperoni?", root.id);
    const last = await post(mia.cookie, conversationId, "yes!!", root.id);

    const messages = await timeline(mia.cookie, conversationId);
    expect(messages.map((m) => m.id)).toEqual([root.id]);
    expect(messages[0]!.thread).toEqual({
      replyCount: 3,
      lastReplyAt: last.body.createdAt,
      replierIds: [mia.userId, mom.userId],
      agentReplied: false,
    });

    const thread = await replies(mom.cookie, conversationId, root.id);
    expect(thread.status).toBe(200);
    expect(thread.body.root).toMatchObject({ id: root.id, body: "pizza tonight?", thread: { replyCount: 3 } });
    expect(thread.body.replies.map((m) => m.body)).toEqual(["yes please", "pepperoni?", "yes!!"]);
    expect(thread.body.nextCursor).toBeNull();
  });

  it("pages replies newest page first", async () => {
    const { mom, conversationId, root } = await setup();
    for (const body of ["one", "two", "three"]) await post(mom.cookie, conversationId, body, root.id);
    const newest = await replies(mom.cookie, conversationId, root.id, "?limit=2");
    expect(newest.body.replies.map((m) => m.body)).toEqual(["two", "three"]);
    const older = await replies(mom.cookie, conversationId, root.id, `?limit=2&before=${newest.body.nextCursor}`);
    expect(older.body.replies.map((m) => m.body)).toEqual(["one"]);
    expect(older.body.nextCursor).toBeNull();
  });

  it("resolves @mentions in replies like any message", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const reply = await post(mom.cookie, conversationId, "@mia what toppings?", root.id);
    expect(reply.body.mentions).toEqual([{ kind: "user", id: mia.userId }]);
  });

  it("counts the agent's visible replies", async () => {
    const { family, conversationId, root, mom } = await setup();
    await postMessage(chat, { familyId: family.id, conversationId, senderKind: "agent", body: "Sounds fun!", parentMessageId: root.id });
    const [shown] = await timeline(mom.cookie, conversationId);
    expect(shown!.thread).toMatchObject({ replyCount: 1, replierIds: [], agentReplied: true });
  });
});

describe("which messages can take replies", () => {
  it("refuses a reply to a reply (threads are one level deep)", async () => {
    const { mom, conversationId, root } = await setup();
    const reply = await post(mom.cookie, conversationId, "first", root.id);
    expect((await post(mom.cookie, conversationId, "nested", reply.body.id)).status).toBe(400);
  });

  it("refuses system notices, pending and removed messages", async () => {
    const { family, mom, conversationId, root } = await setup();
    const notice = await postMessage(chat, { familyId: family.id, conversationId, senderKind: "system", body: "It's bedtime." });
    expect((await post(mom.cookie, conversationId, "but why", notice.id)).status).toBe(400);

    const pending = await postMessage(chat, {
      familyId: family.id,
      conversationId,
      senderKind: "agent",
      body: "thinking",
      status: "pending",
    });
    expect((await post(mom.cookie, conversationId, "?", pending.id)).status).toBe(400);

    await call(mom.cookie, `/api/conversations/${conversationId}/messages/${root.id}`, { method: "DELETE" });
    expect((await post(mom.cookie, conversationId, "too late", root.id)).status).toBe(400);
  });

  it("won't pull a reply across conversations, even ones the poster is in", async () => {
    const { mom, mia, conversationId } = await setup();
    const other = await call<ConversationSummary>(mom.cookie, "/api/conversations", {
      json: { title: "Other", memberIds: [mia.userId] },
    });
    const elsewhere = await post(mom.cookie, other.body.id, "elsewhere");
    expect((await post(mom.cookie, conversationId, "sneaky", elsewhere.body.id)).status).toBe(404);
  });

  it("refuses an unknown root", async () => {
    const { mom, conversationId } = await setup();
    expect((await post(mom.cookie, conversationId, "?", "0190a000-0000-7000-8000-0000000000aa")).status).toBe(404);
  });
});

describe("isolation", () => {
  it("hides threads from family members outside the conversation", async () => {
    const { dad, conversationId, root } = await setup();
    expect((await post(dad.cookie, conversationId, "hi", root.id)).status).toBe(404);
    expect((await replies(dad.cookie, conversationId, root.id)).status).toBe(404);
  });

  it("hides threads from other families", async () => {
    const { conversationId, root } = await setup();
    const other = await setup();
    expect((await post(other.mom.cookie, conversationId, "hi", root.id)).status).toBe(404);
    expect((await replies(other.mom.cookie, conversationId, root.id)).status).toBe(404);
  });

  it("won't list a reply as if it were a root", async () => {
    const { mom, conversationId, root } = await setup();
    const reply = await post(mom.cookie, conversationId, "first", root.id);
    expect((await replies(mom.cookie, conversationId, reply.body.id)).status).toBe(404);
  });
});

describe("summaries count visible replies only", () => {
  it("drops removed replies from the summary and announces each change", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const reply = await post(mia.cookie, conversationId, "yes", root.id);

    const socket = fakeSocket();
    hub.add(mom.userId, socket);
    try {
      await call(mia.cookie, `/api/conversations/${conversationId}/messages/${reply.body.id}`, { method: "DELETE" });
      expect(socket.events.filter((e) => e.type === "thread.updated")).toEqual([
        { type: "thread.updated", conversationId, rootId: root.id, thread: null },
      ]);
    } finally {
      hub.remove(socket);
    }
    const [shown] = await timeline(mom.cookie, conversationId);
    expect(shown!.thread).toBeNull();
    // The removed reply stays in the thread as a placeholder.
    const thread = await replies(mom.cookie, conversationId, root.id);
    expect(thread.body.replies).toMatchObject([{ id: reply.body.id, status: "deleted", body: null }]);
  });

  it("keeps a removed root's thread readable, without the root's content", async () => {
    const { mom, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "yes", root.id);
    await call(mom.cookie, `/api/conversations/${conversationId}/messages/${root.id}`, { method: "DELETE" });

    const [shown] = await timeline(mia.cookie, conversationId);
    expect(shown).toMatchObject({ status: "deleted", body: null, thread: { replyCount: 1 } });
    const thread = await replies(mia.cookie, conversationId, root.id);
    expect(thread.body.root).toMatchObject({ status: "deleted", body: null });
    expect(thread.body.replies.map((m) => m.body)).toEqual(["yes"]);
  });
});

describe("the main timeline stays top-level", () => {
  it("doesn't change the preview, ordering or unread count", async () => {
    const { mom, mia, conversationId, root } = await setup();
    await call(mia.cookie, `/api/conversations/${conversationId}/read`, { json: { messageId: root.id } });
    const before = await listed(mia.cookie, conversationId);

    await post(mom.cookie, conversationId, "a reply", root.id);
    const after = await listed(mia.cookie, conversationId);
    expect(after.lastMessage?.id).toBe(root.id);
    expect(after.lastMessageAt).toBe(before.lastMessageAt);
    expect(after.unreadCount).toBe(0);
  });

  it("refuses a reply id as the conversation's read marker", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const reply = await post(mom.cookie, conversationId, "a reply", root.id);
    const read = await call(mia.cookie, `/api/conversations/${conversationId}/read`, { json: { messageId: reply.body.id } });
    expect(read.status).toBe(400);
  });
});

describe("realtime", () => {
  it("announces a reply and the root's new summary to current members only", async () => {
    const { mom, dad, mia, conversationId, root } = await setup();
    const momSocket = fakeSocket();
    const dadSocket = fakeSocket();
    hub.add(mom.userId, momSocket);
    hub.add(dad.userId, dadSocket);
    try {
      const reply = await post(mia.cookie, conversationId, "yes", root.id);
      expect(momSocket.events.map((e) => e.type)).toEqual(["message.created", "thread.updated"]);
      expect(momSocket.events[0]).toMatchObject({ message: { id: reply.body.id, parentMessageId: root.id } });
      expect(momSocket.events[1]).toMatchObject({ rootId: root.id, thread: { replyCount: 1, replierIds: [mia.userId] } });
      expect(dadSocket.events).toEqual([]);
    } finally {
      hub.remove(momSocket);
      hub.remove(dadSocket);
    }
  });
});

describe("the agent", () => {
  it("triggers the agent from thread replies by the same rules as top-level messages", async () => {
    const { mom, conversationId, root } = await setup();
    hookCalls.length = 0;
    await post(mom.cookie, conversationId, "@sage any ideas?", root.id);
    // The hook is the agent loop's entry point; the trigger rule decides.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reply = hookCalls.at(-1)!;
    expect(reply.parentMessageId).toBe(root.id);
    const group = { kind: "group", agentMode: "mention", archivedAt: null } as ConversationRow;
    const always = { kind: "group", agentMode: "always", archivedAt: null } as ConversationRow;
    const dm = { kind: "agent_dm", agentMode: "always", archivedAt: null } as ConversationRow;
    expect(shouldTriggerTurn(reply, group)).toBe(true);
    expect(shouldTriggerTurn(reply, dm)).toBe(true);
    // Without a mention, a reply in a mention-only group doesn't trigger; in an `always` group it does.
    const plain = { ...reply, mentions: [] };
    expect(shouldTriggerTurn(plain, group)).toBe(false);
    expect(shouldTriggerTurn(plain, always)).toBe(true);
  });
});
