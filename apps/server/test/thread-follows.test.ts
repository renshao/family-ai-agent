/**
 * Following threads (PLAN.md §11, build step 4): who follows a thread, push
 * for replies going to unmuted followers only, per-thread read markers,
 * unread counts (per thread and in the conversation's badge), muting, and
 * that members who left drop out.
 */
import type {
  ChatMessage,
  ConversationListResponse,
  ConversationSummary,
  MessagePage,
  PushPayload,
  RealtimeEvent,
  ThreadFollow,
  ThreadPage,
} from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { postMessage } from "../src/chat/messages.ts";
import { createChatServices, type ChatServices } from "../src/chat/services.ts";
import type { StoredMessage } from "../src/chat/types.ts";
import { conversations } from "../src/db/schema/index.ts";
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

/** Pushes the fake transport accepted. */
const delivered: PushPayload[] = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = { ...testConfig(testDb.url), VAPID_PUBLIC_KEY: "test-public-key", VAPID_PRIVATE_KEY: "test-private-key" };
  hub = new RealtimeHub();
  chat = createChatServices({
    db: testDb.db,
    config,
    hub,
    pushSend: async (_target, payload) => {
      delivered.push(JSON.parse(payload) as PushPayload);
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
 * A family (mom, dad, teen kai, kid mia) in one group "Family", and one
 * root message from mom. Everyone has read the main timeline.
 */
async function setup() {
  counter += 1;
  const family = await createFamily(testDb.db);
  const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", displayName: "Mom", email: `mom${counter}@example.com` });
  const dad = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "dad", displayName: "Dad", email: `dad${counter}@example.com` });
  const kai = await joinFamily(app, testDb.db, family.id, { role: "teen", handle: "kai", displayName: "Kai" });
  const mia = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia", displayName: "Mia" });
  const group = await call<ConversationSummary>(mom.cookie, "/api/conversations", {
    json: { title: "Family", memberIds: [dad.userId, kai.userId, mia.userId] },
  });
  expect(group.status).toBe(201);
  const conversationId = group.body.id;
  const root = await post(mom.cookie, conversationId, "pizza tonight?");
  for (const member of [dad, kai, mia]) {
    await call(member.cookie, `/api/conversations/${conversationId}/read`, { json: { messageId: root.body.id } });
  }
  return { family, mom, dad, kai, mia, conversationId, root: root.body };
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

/** The caller's follow state for a thread, from the replies page. */
async function follow(cookie: string, conversationId: string, rootId: string): Promise<ThreadFollow | null> {
  const page = await call<ThreadPage>(cookie, `/api/conversations/${conversationId}/messages/${rootId}/replies`);
  expect(page.status).toBe(200);
  return page.body.follow;
}

/** The caller's unread badge for a conversation. */
async function unread(cookie: string, conversationId: string): Promise<number> {
  const list = await call<ConversationListResponse>(cookie, "/api/conversations");
  return list.body.conversations.find((c) => c.id === conversationId)!.unreadCount;
}

/** Moves the caller's read marker in a thread. */
function readThread(cookie: string, conversationId: string, rootId: string, messageId: string) {
  return call(cookie, `/api/conversations/${conversationId}/messages/${rootId}/replies/read`, { json: { messageId } });
}

/** Mutes or unmutes a thread for the caller. */
function muteThread(cookie: string, conversationId: string, rootId: string, muted: boolean) {
  return call<ThreadFollow>(cookie, `/api/conversations/${conversationId}/messages/${rootId}/replies/mute`, {
    method: "PUT",
    json: { muted },
  });
}

/** Who would be push-notified about `message` (the notifier's own recipient rule). */
async function pushRecipients(message: StoredMessage): Promise<string[]> {
  const [conversation] = await testDb.db.select().from(conversations).where(eq(conversations.id, message.conversationId));
  const report = await chat.notifier.deliver(message, conversation!);
  return [...report.recipients].sort();
}

/** Posts a reply through the service, as a member, and returns the stored message (for push checks). */
function serviceReply(familyId: string, conversationId: string, rootId: string, senderUserId: string, body: string) {
  return postMessage(chat, { familyId, conversationId, senderKind: "user", senderUserId, body, parentMessageId: rootId });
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

describe("who follows a thread", () => {
  it("the root's author and each replier, from the first reply", async () => {
    const { mom, dad, mia, conversationId, root } = await setup();
    expect(await follow(mom.cookie, conversationId, root.id)).toBeNull();
    await post(mia.cookie, conversationId, "yes", root.id);
    expect(await follow(mom.cookie, conversationId, root.id)).toMatchObject({ muted: false });
    expect(await follow(mia.cookie, conversationId, root.id)).toMatchObject({ muted: false });
    expect(await follow(dad.cookie, conversationId, root.id)).toBeNull();
  });

  it("members @mentioned in a reply, but not the agent or people outside the conversation", async () => {
    const { family, dad, kai, mia, conversationId, root } = await setup();
    // An outsider: a family member who isn't in this group.
    const gran = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "gran", email: `gran${counter}@example.com` });
    await post(mia.cookie, conversationId, "@dad @gran @sage what do you think?", root.id);
    expect(await follow(dad.cookie, conversationId, root.id)).toMatchObject({ muted: false });
    expect(await follow(kai.cookie, conversationId, root.id)).toBeNull();
    expect((await call(gran.cookie, `/api/conversations/${conversationId}/messages/${root.id}/replies`)).status).toBe(404);
  });

  it("is listed on the history page for roots the caller follows", async () => {
    const { mom, kai, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "yes", root.id);
    const momPage = await call<MessagePage>(mom.cookie, `/api/conversations/${conversationId}/messages`);
    expect(momPage.body.followedThreads).toEqual([{ rootId: root.id, muted: false, unreadCount: 1 }]);
    const kaiPage = await call<MessagePage>(kai.cookie, `/api/conversations/${conversationId}/messages`);
    expect(kaiPage.body.followedThreads).toEqual([]);
  });
});

describe("push for replies", () => {
  it("goes to unmuted followers only, while main-timeline messages still reach everyone", async () => {
    const { family, mom, dad, kai, mia, conversationId, root } = await setup();
    const first = await serviceReply(family.id, conversationId, root.id, mia.userId, "yes");
    expect(await pushRecipients(first)).toEqual([mom.userId]);

    // A mention brings dad in, in the same reply.
    const second = await serviceReply(family.id, conversationId, root.id, mia.userId, "@dad pepperoni?");
    expect(await pushRecipients(second)).toEqual([dad.userId, mom.userId].sort());

    const topLevel = await postMessage(chat, { familyId: family.id, conversationId, senderKind: "user", senderUserId: mia.userId, body: "new topic" });
    expect(await pushRecipients(topLevel)).toEqual([dad.userId, kai.userId, mom.userId].sort());
  });

  it("is titled as a reply and opens the thread", async () => {
    const { family, mia, conversationId, root, mom } = await setup();
    // Mom needs a device for the fake transport to record a payload.
    await sendRequest(app, "/api/push/subscriptions", {
      cookie: mom.cookie,
      json: { endpoint: `https://push.example.com/mom-${counter}`, keys: { p256dh: "key", auth: "secret" } },
    });
    delivered.length = 0;
    // Posting sends the push itself (fire-and-forget); wait for it to land.
    await serviceReply(family.id, conversationId, root.id, mia.userId, "yes");
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([
      { title: "Mia replied in Family", body: "yes", url: `/c/${conversationId}?thread=${root.id}`, conversationId },
    ]);
  });

  it("includes the agent's replies to followers", async () => {
    const { family, mom, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "yes", root.id);
    const agentReply = await postMessage(chat, { familyId: family.id, conversationId, senderKind: "agent", body: "Fun!", parentMessageId: root.id });
    expect(await pushRecipients(agentReply)).toEqual([mia.userId, mom.userId].sort());
  });

  it("stops for members who leave the conversation", async () => {
    const { family, mom, dad, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "@dad yes", root.id);
    expect((await call(dad.cookie, `/api/conversations/${conversationId}/members/${dad.userId}`, { method: "DELETE" })).status).toBe(204);
    const reply = await serviceReply(family.id, conversationId, root.id, mia.userId, "still there?");
    expect(await pushRecipients(reply)).toEqual([mom.userId]);
  });
});

describe("muting a thread", () => {
  it("silences push and unread, and survives later replies", async () => {
    const { family, mom, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "yes", root.id);
    const muted = await muteThread(mom.cookie, conversationId, root.id, true);
    expect(muted.body).toEqual({ rootId: root.id, muted: true, unreadCount: 0 });

    const reply = await serviceReply(family.id, conversationId, root.id, mia.userId, "hello?");
    expect(await pushRecipients(reply)).toEqual([]);
    expect(await unread(mom.cookie, conversationId)).toBe(0);
    expect(await follow(mom.cookie, conversationId, root.id)).toMatchObject({ muted: true });

    const unmuted = await muteThread(mom.cookie, conversationId, root.id, false);
    expect(unmuted.body).toMatchObject({ muted: false, unreadCount: 2 });
  });

  it("muting a thread you don't follow keeps a later @mention from pulling you in", async () => {
    const { family, kai, mia, conversationId, root } = await setup();
    expect((await muteThread(kai.cookie, conversationId, root.id, true)).status).toBe(200);
    const reply = await serviceReply(family.id, conversationId, root.id, mia.userId, "@kai you too?");
    expect(await pushRecipients(reply)).not.toContain(kai.userId);
    expect(await follow(kai.cookie, conversationId, root.id)).toMatchObject({ muted: true, unreadCount: 0 });
  });

  it("refuses non-members, other families and replies used as roots", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const other = await setup();
    expect((await muteThread(other.mom.cookie, conversationId, root.id, true)).status).toBe(404);
    const reply = await post(mia.cookie, conversationId, "yes", root.id);
    expect((await muteThread(mom.cookie, conversationId, reply.body.id, true)).status).toBe(404);
  });
});

describe("unread replies and thread read markers", () => {
  it("counts others' visible replies in the badge and the thread, and clears as the marker moves", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const first = await post(mia.cookie, conversationId, "one", root.id);
    const second = await post(mia.cookie, conversationId, "two", root.id);
    expect(await unread(mom.cookie, conversationId)).toBe(2);
    expect(await follow(mom.cookie, conversationId, root.id)).toMatchObject({ unreadCount: 2 });
    // The replier's own replies are never unread for them.
    expect(await unread(mia.cookie, conversationId)).toBe(0);

    expect((await readThread(mom.cookie, conversationId, root.id, first.body.id)).status).toBe(204);
    expect(await unread(mom.cookie, conversationId)).toBe(1);
    await readThread(mom.cookie, conversationId, root.id, second.body.id);
    expect(await unread(mom.cookie, conversationId)).toBe(0);
    // Never backwards.
    await readThread(mom.cookie, conversationId, root.id, first.body.id);
    expect(await unread(mom.cookie, conversationId)).toBe(0);
  });

  it("doesn't count removed replies", async () => {
    const { mom, mia, conversationId, root } = await setup();
    const reply = await post(mia.cookie, conversationId, "oops", root.id);
    await call(mia.cookie, `/api/conversations/${conversationId}/messages/${reply.body.id}`, { method: "DELETE" });
    expect(await unread(mom.cookie, conversationId)).toBe(0);
  });

  it("only counts replies from when a mentioned member started following", async () => {
    const { dad, mia, conversationId, root } = await setup();
    await post(mia.cookie, conversationId, "one", root.id);
    await post(mia.cookie, conversationId, "two", root.id);
    await post(mia.cookie, conversationId, "@dad three", root.id);
    expect(await follow(dad.cookie, conversationId, root.id)).toMatchObject({ unreadCount: 1 });
    expect(await unread(dad.cookie, conversationId)).toBe(1);
  });

  it("is a no-op for a non-follower, and refuses replies from other threads", async () => {
    const { mom, kai, mia, conversationId, root } = await setup();
    const reply = await post(mia.cookie, conversationId, "yes", root.id);
    expect((await readThread(kai.cookie, conversationId, root.id, reply.body.id)).status).toBe(204);
    expect(await follow(kai.cookie, conversationId, root.id)).toBeNull();

    const otherRoot = await post(mom.cookie, conversationId, "another topic");
    expect((await readThread(mom.cookie, conversationId, otherRoot.body.id, reply.body.id)).status).toBe(404);
    expect((await readThread(mom.cookie, conversationId, root.id, root.id)).status).toBe(404);
  });

  it("syncs the marker to the reader's own devices only", async () => {
    const { mom, dad, mia, conversationId, root } = await setup();
    const reply = await post(mia.cookie, conversationId, "yes", root.id);
    const momSocket = fakeSocket();
    const dadSocket = fakeSocket();
    hub.add(mom.userId, momSocket);
    hub.add(dad.userId, dadSocket);
    try {
      await readThread(mom.cookie, conversationId, root.id, reply.body.id);
      expect(momSocket.events).toEqual([{ type: "thread.read", conversationId, rootId: root.id, messageId: reply.body.id }]);
      expect(dadSocket.events).toEqual([]);
    } finally {
      hub.remove(momSocket);
      hub.remove(dadSocket);
    }
  });
});
