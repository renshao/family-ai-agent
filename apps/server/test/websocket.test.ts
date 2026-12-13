/**
 * The `/api/ws` endpoint on a real local HTTP server: Origin and session
 * checks on upgrade, the hello event, live message delivery, the `viewing`
 * client message, and closing sockets whose session has ended.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { RealtimeEvent } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createChatServices } from "../src/chat/services.ts";
import { users } from "../src/db/schema/index.ts";
import { createHeaderAuthenticator } from "../src/realtime/authenticate.ts";
import { RealtimeHub } from "../src/realtime/hub.ts";
import { attachWebSocketServer, CLOSE_UNAUTHORIZED } from "../src/realtime/ws-server.ts";
import {
  createFamily,
  createTestDatabase,
  joinFamily,
  recordingMailer,
  sendRequest,
  TEST_ORIGIN,
  testConfig,
  type TestDatabase,
} from "./helpers.ts";

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
let server: Server;
let websockets: { close: () => void };
let hub: RealtimeHub;
let wsUrl: string;

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  const auth = createAuth(testDb.db, config, recordingMailer());
  hub = new RealtimeHub();
  const chat = createChatServices({ db: testDb.db, config, hub, pushSend: null });
  app = createApp({ db: testDb.db, auth, config, chat });
  server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s as Server));
  });
  websockets = attachWebSocketServer({
    server,
    hub,
    authenticate: createHeaderAuthenticator(auth, testDb.db),
    publicUrl: TEST_ORIGIN,
    sessionRecheckMs: 100,
  });
  wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/ws`;
});
afterAll(async () => {
  websockets?.close();
  await new Promise((resolve) => server?.close(resolve));
  await testDb?.drop();
});

/** Opens a socket and resolves with it and its first event, or rejects with the HTTP status. */
function connect(headers: Record<string, string>) {
  return new Promise<{ ws: WebSocket; events: RealtimeEvent[]; next: () => Promise<RealtimeEvent> }>(
    (resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers });
      const events: RealtimeEvent[] = [];
      // Events not yet consumed by next(), and next() calls still waiting.
      const queue: RealtimeEvent[] = [];
      const waiters: Array<(e: RealtimeEvent) => void> = [];
      ws.on("message", (data) => {
        const event = JSON.parse(String(data)) as RealtimeEvent;
        events.push(event);
        if (event.type === "hello") return resolve({ ws, events, next });
        const waiter = waiters.shift();
        if (waiter) waiter(event);
        else queue.push(event);
      });
      ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on("error", reject);
      /** The next event after `hello`, whether it already arrived or not. */
      function next() {
        const queued = queue.shift();
        if (queued) return Promise.resolve(queued);
        return new Promise<RealtimeEvent>((r) => waiters.push(r));
      }
    },
  );
}

describe("/api/ws", () => {
  it("refuses wrong origins and missing sessions", async () => {
    const family = await createFamily(testDb.db);
    const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", email: "wsmom@example.com" });
    await expect(connect({ Origin: "https://evil.example.com", Cookie: mom.cookie })).rejects.toThrow("HTTP 403");
    await expect(connect({ Origin: TEST_ORIGIN })).rejects.toThrow("HTTP 401");
  });

  it("greets members and delivers messages live", async () => {
    const family = await createFamily(testDb.db);
    const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", email: "wsmom2@example.com" });
    const mia = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia" });
    const socket = await connect({ Origin: TEST_ORIGIN, Cookie: mia.cookie });
    expect(socket.events[0]).toEqual({ type: "hello", userId: mia.userId });

    const group = (await (
      await sendRequest(app, "/api/conversations", { cookie: mom.cookie, json: { title: "Live", memberIds: [mia.userId] } })
    ).json()) as { id: string };
    expect(await socket.next()).toEqual({ type: "conversation.updated", conversationId: group.id });

    const received = socket.next();
    await sendRequest(app, `/api/conversations/${group.id}/messages`, { cookie: mom.cookie, json: { body: "hello live" } });
    expect(await received).toMatchObject({ type: "message.created", message: { body: "hello live" } });

    // The client reports what it is looking at; the hub records it.
    socket.ws.send(JSON.stringify({ type: "viewing", conversationId: group.id }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.isViewing(mia.userId, group.id)).toBe(true);
    socket.ws.close();
  });

  it("closes the socket once the member is suspended", async () => {
    const family = await createFamily(testDb.db);
    const dad = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "dad", email: "wsdad@example.com" });
    const socket = await connect({ Origin: TEST_ORIGIN, Cookie: dad.cookie });
    const closed = new Promise<number>((resolve) => socket.ws.on("close", (code) => resolve(code)));
    await testDb.db.update(users).set({ status: "suspended" }).where(eq(users.id, dad.userId));
    expect(await closed).toBe(CLOSE_UNAUTHORIZED);
  });
});
