/**
 * Emoji reactions end to end through the HTTP app (PLAN.md §11, build step
 * 2): adding and removing, idempotency, ordering, the allowlist, who may
 * react to what (membership, family, visible messages only), stripping on
 * hidden messages, and the `reaction.changed` realtime event.
 */
import type { ChatMessage, ConversationSummary, MessagePage, RealtimeEvent, ReactionsResponse } from "@family-ai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { postMessage } from "../src/chat/messages.ts";
import { createChatServices, type ChatServices } from "../src/chat/services.ts";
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

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  hub = new RealtimeHub();
  chat = createChatServices({ db: testDb.db, config, hub, pushSend: null });
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, chat });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Unique suffix so parent emails never collide across tests. */
let counter = 0;

/**
 * A family (mom, dad, kid mia) with a group of mom and mia only, so dad is a
 * family member who is NOT in the conversation, and one message from mom.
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
  const message = await call<ChatMessage>(mom.cookie, `/api/conversations/${group.body.id}/messages`, {
    json: { body: "pizza tonight?" },
  });
  expect(message.status).toBe(201);
  return { family, mom, dad, mia, conversationId: group.body.id, message: message.body };
}

/** Calls the API as `cookie` and returns status and parsed JSON. */
async function call<T = unknown>(cookie: string, path: string, init: { method?: string; json?: unknown } = {}) {
  const response = await sendRequest(app, path, { ...init, cookie });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Adds (`PUT`) or removes (`DELETE`) a reaction as `cookie`. */
function react(cookie: string, conversationId: string, messageId: string, emoji: unknown, method: "PUT" | "DELETE" = "PUT") {
  return call<ReactionsResponse>(cookie, `/api/conversations/${conversationId}/messages/${messageId}/reactions`, {
    method,
    json: { key: { kind: "unicode", emoji } },
  });
}

/** The newest page of a conversation's history, as `cookie`. */
async function history(cookie: string, conversationId: string) {
  const page = await call<MessagePage>(cookie, `/api/conversations/${conversationId}/messages`);
  expect(page.status).toBe(200);
  return page.body.messages;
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

/** The `reaction.changed` events a socket received. */
function reactionEvents(socket: { events: RealtimeEvent[] }) {
  return socket.events.filter((event) => event.type === "reaction.changed");
}

describe("adding and removing reactions", () => {
  it("groups reactions per emoji, in the order they were first added, and shows them in history", async () => {
    const { mom, mia, conversationId, message } = await setup();
    expect((await react(mia.cookie, conversationId, message.id, "❤️")).status).toBe(200);
    await react(mom.cookie, conversationId, message.id, "👍");
    const last = await react(mom.cookie, conversationId, message.id, "❤️");
    const expected = [
      { key: { kind: "unicode", emoji: "❤️" }, userIds: [mia.userId, mom.userId] },
      { key: { kind: "unicode", emoji: "👍" }, userIds: [mom.userId] },
    ];
    expect(last.body.reactions).toEqual(expected);
    const [shown] = await history(mia.cookie, conversationId);
    expect(shown?.reactions).toEqual(expected);
  });

  it("is idempotent: adding twice keeps one reaction and announces it once", async () => {
    const { mom, mia, conversationId, message } = await setup();
    const socket = fakeSocket();
    hub.add(mom.userId, socket);
    try {
      await react(mia.cookie, conversationId, message.id, "🎉");
      const again = await react(mia.cookie, conversationId, message.id, "🎉");
      expect(again.status).toBe(200);
      expect(again.body.reactions).toEqual([{ key: { kind: "unicode", emoji: "🎉" }, userIds: [mia.userId] }]);
      expect(reactionEvents(socket)).toHaveLength(1);
    } finally {
      hub.remove(socket);
    }
  });

  it("removes only the caller's own reaction; removing one you don't have is a no-op", async () => {
    const { mom, mia, conversationId, message } = await setup();
    await react(mom.cookie, conversationId, message.id, "👍");
    await react(mia.cookie, conversationId, message.id, "👍");
    const removed = await react(mia.cookie, conversationId, message.id, "👍", "DELETE");
    expect(removed.body.reactions).toEqual([{ key: { kind: "unicode", emoji: "👍" }, userIds: [mom.userId] }]);

    const socket = fakeSocket();
    hub.add(mom.userId, socket);
    try {
      const noop = await react(mia.cookie, conversationId, message.id, "👍", "DELETE");
      expect(noop.status).toBe(200);
      expect(reactionEvents(socket)).toHaveLength(0);
    } finally {
      hub.remove(socket);
    }
  });

  it("lets kids react", async () => {
    const { mia, conversationId, message } = await setup();
    expect((await react(mia.cookie, conversationId, message.id, "😂")).status).toBe(200);
  });
});

describe("the emoji allowlist", () => {
  it("rejects emoji outside the allowlist, text, and malformed keys", async () => {
    const { mia, conversationId, message } = await setup();
    expect((await react(mia.cookie, conversationId, message.id, "🍆")).status).toBe(400);
    expect((await react(mia.cookie, conversationId, message.id, "lol")).status).toBe(400);
    const bare = await call(mia.cookie, `/api/conversations/${conversationId}/messages/${message.id}/reactions`, {
      method: "PUT",
      json: { key: "👍" },
    });
    expect(bare.status).toBe(400);
    expect(await history(mia.cookie, conversationId)).toMatchObject([{ reactions: [] }]);
  });
});

describe("who may react to what", () => {
  it("hides the conversation from a family member who isn't in it", async () => {
    const { dad, conversationId, message } = await setup();
    expect((await react(dad.cookie, conversationId, message.id, "👍")).status).toBe(404);
  });

  it("hides the conversation from another family", async () => {
    const { conversationId, message } = await setup();
    const other = await setup();
    expect((await react(other.mom.cookie, conversationId, message.id, "👍")).status).toBe(404);
  });

  it("won't reach a message through a conversation it isn't in", async () => {
    const { mom, mia, conversationId } = await setup();
    // Mom and Mia share a second conversation; its message id must not work via the first.
    const second = await call<ConversationSummary>(mom.cookie, "/api/conversations", {
      json: { title: "Other", memberIds: [mia.userId] },
    });
    const elsewhere = await call<ChatMessage>(mom.cookie, `/api/conversations/${second.body.id}/messages`, {
      json: { body: "elsewhere" },
    });
    expect((await react(mia.cookie, conversationId, elsewhere.body.id, "👍")).status).toBe(404);
  });

  it("refuses reactions on a pending message (e.g. an agent reply still being checked)", async () => {
    const { family, mia, conversationId } = await setup();
    const pending = await postMessage(chat, {
      familyId: family.id,
      conversationId,
      senderKind: "agent",
      body: "thinking…",
      status: "pending",
    });
    expect((await react(mia.cookie, conversationId, pending.id, "👍")).status).toBe(400);
  });

  it("refuses new reactions on a hidden message and never shows its old ones", async () => {
    const { mom, mia, conversationId, message } = await setup();
    await react(mia.cookie, conversationId, message.id, "👍");

    const socket = fakeSocket();
    hub.add(mia.userId, socket);
    try {
      const hidden = await call<ChatMessage>(mom.cookie, `/api/conversations/${conversationId}/messages/${message.id}`, {
        method: "DELETE",
      });
      expect(hidden.body).toMatchObject({ status: "deleted", reactions: [] });
      const updated = socket.events.find((event) => event.type === "message.updated");
      expect(updated).toMatchObject({ message: { status: "deleted", reactions: [] } });

      expect((await react(mom.cookie, conversationId, message.id, "😢")).status).toBe(400);
      expect(await history(mia.cookie, conversationId)).toMatchObject([{ status: "deleted", reactions: [] }]);

      // Mia can still take hers back, but nobody is told: clients never see reactions on placeholders.
      expect((await react(mia.cookie, conversationId, message.id, "👍", "DELETE")).status).toBe(200);
      expect(reactionEvents(socket)).toHaveLength(0);
    } finally {
      hub.remove(socket);
    }
  });
});

describe("realtime", () => {
  it("sends the full list to current members only", async () => {
    const { mom, dad, mia, conversationId, message } = await setup();
    const momSocket = fakeSocket();
    const dadSocket = fakeSocket();
    hub.add(mom.userId, momSocket);
    hub.add(dad.userId, dadSocket);
    try {
      await react(mia.cookie, conversationId, message.id, "🚀");
      expect(reactionEvents(momSocket)).toEqual([
        {
          type: "reaction.changed",
          conversationId,
          messageId: message.id,
          reactions: [{ key: { kind: "unicode", emoji: "🚀" }, userIds: [mia.userId] }],
        },
      ]);
      expect(reactionEvents(dadSocket)).toHaveLength(0);
    } finally {
      hub.remove(momSocket);
      hub.remove(dadSocket);
    }
  });
});
