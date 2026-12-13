/**
 * Web push: subscription routes and the notifier's recipient rules and
 * cleanup, with a fake push transport (tests never reach a push service).
 */
import type { ChatMessage, ConversationSummary, PushPayload } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { postMessage } from "../src/chat/messages.ts";
import { createChatServices, type ChatServices } from "../src/chat/services.ts";
import { conversations, pushSubscriptions } from "../src/db/schema/index.ts";
import type { PushTarget } from "../src/push/web-push.ts";
import { RealtimeHub } from "../src/realtime/hub.ts";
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

/** Pushes the fake transport accepted, by endpoint. */
const delivered: Array<{ endpoint: string; payload: PushPayload }> = [];
/** Endpoints the fake push service reports as gone (410). */
const goneEndpoints = new Set<string>();
/** Members the fake quiet-hours hook silences. */
const quiet = new Set<string>();

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = { ...testConfig(testDb.url), VAPID_PUBLIC_KEY: "test-public-key", VAPID_PRIVATE_KEY: "test-private-key" };
  hub = new RealtimeHub();
  chat = createChatServices({
    db: testDb.db,
    config,
    hub,
    pushSend: async (target: PushTarget, payload: string) => {
      if (goneEndpoints.has(target.endpoint)) throw Object.assign(new Error("gone"), { statusCode: 410 });
      delivered.push({ endpoint: target.endpoint, payload: JSON.parse(payload) as PushPayload });
    },
    shouldNotify: async (userId) => !quiet.has(userId),
  });
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, chat });
});
afterAll(async () => {
  await testDb?.drop();
});

let counter = 0;

/** A family with a parent and a kid, both with one push subscription. */
async function setup() {
  counter += 1;
  const family = await createFamily(testDb.db);
  const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", displayName: "Mom", email: `pmom${counter}@example.com` });
  const mia = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia", displayName: "Mia" });
  const momEndpoint = `https://push.example.com/mom-${counter}`;
  const miaEndpoint = `https://push.example.com/mia-${counter}`;
  for (const [cookie, endpoint] of [
    [mom.cookie, momEndpoint],
    [mia.cookie, miaEndpoint],
  ] as const) {
    const response = await sendRequest(app, "/api/push/subscriptions", {
      cookie,
      json: { endpoint, keys: { p256dh: "key", auth: "secret" } },
    });
    expect(response.status).toBe(204);
  }
  const groupResponse = await sendRequest(app, "/api/conversations", {
    cookie: mom.cookie,
    json: { title: "Dinner", memberIds: [mia.userId] },
  });
  const group = (await groupResponse.json()) as ConversationSummary;
  const [conversation] = await testDb.db.select().from(conversations).where(eq(conversations.id, group.id));
  return { family, mom, mia, momEndpoint, miaEndpoint, group, conversation: conversation! };
}

/** Posts as a member and waits for the fire-and-forget push to settle. */
async function postAndSettle(cookie: string, conversationId: string, body: string) {
  const response = await sendRequest(app, `/api/conversations/${conversationId}/messages`, { cookie, json: { body } });
  expect(response.status).toBe(201);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return (await response.json()) as ChatMessage;
}

describe("push routes", () => {
  it("serves the VAPID public key to members only", async () => {
    const { mom } = await setup();
    const response = await sendRequest(app, "/api/push/key", { cookie: mom.cookie });
    expect(await response.json()).toEqual({ publicKey: "test-public-key" });
    expect((await sendRequest(app, "/api/push/key")).status).toBe(401);
  });

  it("registers idempotently, moves a device to whoever subscribes, and unsubscribes only your own", async () => {
    const { mom, mia, momEndpoint } = await setup();
    // Same device, now signed in as mia: the subscription moves to her.
    await sendRequest(app, "/api/push/subscriptions", {
      cookie: mia.cookie,
      json: { endpoint: momEndpoint, keys: { p256dh: "k2", auth: "s2" } },
    });
    const rows = await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, momEndpoint));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(mia.userId);

    // Mom can't remove what is now mia's.
    await sendRequest(app, "/api/push/subscriptions", { method: "DELETE", cookie: mom.cookie, json: { endpoint: momEndpoint } });
    expect(await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, momEndpoint))).toHaveLength(1);
    await sendRequest(app, "/api/push/subscriptions", { method: "DELETE", cookie: mia.cookie, json: { endpoint: momEndpoint } });
    expect(await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, momEndpoint))).toHaveLength(0);
  });

  it("rejects non-HTTPS endpoints", async () => {
    const { mom } = await setup();
    const response = await sendRequest(app, "/api/push/subscriptions", {
      cookie: mom.cookie,
      json: { endpoint: "http://insecure.example.com/x", keys: { p256dh: "k", auth: "s" } },
    });
    expect(response.status).toBe(400);
  });

  it("reports push disabled when there are no VAPID keys", async () => {
    const plainConfig = testConfig(testDb.url);
    const plain = createApp({ db: testDb.db, auth: createAuth(testDb.db, plainConfig, recordingMailer()), config: plainConfig });
    const family = await createFamily(testDb.db);
    const dad = await joinFamily(plain, testDb.db, family.id, { role: "parent", handle: "dad", email: `nopush${counter}@example.com` });
    const response = await sendRequest(plain, "/api/push/key", { cookie: dad.cookie });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "push_disabled" });
  });
});

describe("push notifier", () => {
  it("notifies other members, not the sender, with a rendered preview", async () => {
    const { mom, mia, momEndpoint, miaEndpoint, group } = await setup();
    const before = delivered.length;
    await postAndSettle(mom.cookie, group.id, "Dinner at 6, @mia!");
    const sent = delivered.slice(before);
    expect(sent.map((d) => d.endpoint)).toEqual([miaEndpoint]);
    expect(sent[0]!.payload).toEqual({
      title: "Mom in Dinner",
      body: "Dinner at 6, @mia!",
      url: `/c/${group.id}`,
      conversationId: group.id,
    });
    expect(sent.some((d) => d.endpoint === momEndpoint)).toBe(false);

    const [row] = await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, miaEndpoint));
    expect(row!.lastUsedAt).toBeInstanceOf(Date);
    expect(mia.userId).toBeDefined();
  });

  it("skips muted members, members viewing the conversation, and quiet hours", async () => {
    const { mom, mia, group } = await setup();

    await sendRequest(app, `/api/conversations/${group.id}/mute`, { method: "PUT", cookie: mia.cookie, json: { muted: true } });
    let before = delivered.length;
    await postAndSettle(mom.cookie, group.id, "muted");
    expect(delivered.length).toBe(before);
    await sendRequest(app, `/api/conversations/${group.id}/mute`, { method: "PUT", cookie: mia.cookie, json: { muted: false } });

    const socket = { readyState: 1, send() {}, ping() {}, close() {}, terminate() {} };
    hub.add(mia.userId, socket);
    hub.setViewing(socket, group.id);
    before = delivered.length;
    await postAndSettle(mom.cookie, group.id, "she is looking");
    expect(delivered.length).toBe(before);
    hub.remove(socket);

    quiet.add(mia.userId);
    before = delivered.length;
    await postAndSettle(mom.cookie, group.id, "bedtime");
    expect(delivered.length).toBe(before);
    quiet.delete(mia.userId);
  });

  it("never announces non-visible messages, and does when they are revealed", async () => {
    const { family, mia, miaEndpoint, conversation } = await setup();
    const before = delivered.length;
    const pending = await postMessage(chat, {
      familyId: family.id,
      conversationId: conversation.id,
      senderKind: "agent",
      body: "secret draft",
      status: "pending",
    });
    const report = await chat.notifier.deliver(pending, conversation);
    expect(report.recipients).toEqual([]);
    expect(delivered.length).toBe(before);

    const visible = { ...pending, status: "visible" as const };
    const revealed = await chat.notifier.deliver(visible, conversation);
    expect(revealed.recipients.sort()).toEqual([mia.userId, conversation.createdBy!].sort());
    expect(delivered.slice(before).some((d) => d.endpoint === miaEndpoint && d.payload.title === "Sage in Dinner")).toBe(true);
  });

  it("deletes subscriptions the push service reports gone", async () => {
    const { mom, miaEndpoint, group } = await setup();
    goneEndpoints.add(miaEndpoint);
    await postAndSettle(mom.cookie, group.id, "anyone there?");
    const rows = await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, miaEndpoint));
    expect(rows).toHaveLength(0);
  });
});
