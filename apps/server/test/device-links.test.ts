/**
 * Device links: a member makes a one-time link on a signed-in device and
 * opens it on another one, which is then signed in as them (and saves a
 * passkey there). Covers who may make links (self; admins for teens and kids
 * only), single use, expiry, only the newest link working, suspended members,
 * family scoping, and the new-device announcements (to the member, and to
 * parents for teens and kids).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createChatServices } from "../src/chat/services.ts";
import { deviceLinks, messages, pushSubscriptions, users } from "../src/db/schema/index.ts";
import { createDeviceAddedNotifier } from "../src/devices/notify.ts";
import type { PushSend } from "../src/push/web-push.ts";
import {
  cookieFromResponse,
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
/** Payloads pushed by the fake web-push sender, with the device they went to. */
const pushed: { endpoint: string; payload: string }[] = [];

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  const pushSend: PushSend = async (target, payload) => {
    pushed.push({ endpoint: target.endpoint, payload });
  };
  const chat = createChatServices({ db: testDb.db, config, pushSend });
  app = createApp({
    db: testDb.db,
    // Wired like src/index.ts, so redeeming a link announces the new device.
    auth: createAuth(testDb.db, config, recordingMailer(), {
      onDeviceLinkRedeemed: createDeviceAddedNotifier(chat, pushSend),
    }),
    config,
    chat,
    pushSend,
  });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Counter so every family gets unique handles and emails. */
let familyCounter = 0;

/** A family with an admin parent, a non-admin parent, a teen and a kid. Both parents have a push device. */
async function setup() {
  familyCounter += 1;
  const n = familyCounter;
  const family = await createFamily(testDb.db, `Family ${n}`);
  const join = (role: "parent" | "teen" | "kid", handle: string, admin = false) =>
    joinFamily(app, testDb.db, family.id, {
      role,
      handle,
      admin,
      displayName: handle[0]!.toUpperCase() + handle.slice(1),
      email: role === "parent" ? `${handle}${n}@example.com` : undefined,
    });
  const members = {
    family,
    admin: await join("parent", "mom", true),
    parent: await join("parent", "dad"),
    teen: await join("teen", "leo"),
    kid: await join("kid", "mia"),
  };
  for (const parent of [members.admin, members.parent]) {
    await testDb.db.insert(pushSubscriptions).values({
      familyId: family.id,
      userId: parent.userId,
      endpoint: `https://push.example/${parent.userId}`,
      p256dh: "key",
      auth: "auth",
    });
  }
  pushed.length = 0;
  return members;
}

/** Makes a link as `cookie` (for themselves, or for `forUserId`). */
async function makeLink(cookie: string, forUserId?: string) {
  const path = forUserId ? `/api/device-links/members/${forUserId}` : "/api/device-links";
  return sendRequest(app, path, { cookie, json: {} });
}

/** The secret token at the end of a device link URL. */
function tokenOf(url: string): string {
  return decodeURIComponent(url.split("/device/")[1]!);
}

/** Redeems a token from a fresh device (no cookie). */
function redeem(token: string) {
  return sendRequest(app, "/api/auth/device-link/redeem", { json: { token } });
}

/** Who a session cookie is signed in as. */
async function whoAmI(cookie: string): Promise<string | null> {
  const response = await sendRequest(app, "/api/me", { cookie });
  if (response.status !== 200) return null;
  return ((await response.json()) as { id: string }).id;
}

/** System messages posted in a member's agent chat. */
async function systemMessagesFor(familyId: string, userId: string): Promise<string[]> {
  const { conversations } = await import("../src/db/schema/index.ts");
  const rows = await testDb.db
    .select({ body: messages.body })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        eq(messages.familyId, familyId),
        eq(messages.senderKind, "system"),
        eq(conversations.kind, "agent_dm"),
        eq(conversations.createdBy, userId),
      ),
    );
  return rows.map((row) => row.body ?? "");
}

describe("adding your own device", () => {
  it("signs a new device in as you, once", async () => {
    const { admin } = await setup();
    const response = await makeLink(admin.cookie);
    expect(response.status).toBe(201);
    const { url, expiresAt } = (await response.json()) as { url: string; expiresAt: string };
    expect(url).toMatch(/\/device\/[A-Za-z0-9_-]{43}$/);
    // 15 minutes (DEVICE_LINK_TTL_MINUTES), give or take the test's own runtime.
    const minutes = (new Date(expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    const token = tokenOf(url);
    const preview = await sendRequest(app, `/api/device-links/${encodeURIComponent(token)}`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ displayName: "Mom", handle: "mom", role: "parent", madeBy: null });

    const first = await redeem(token);
    expect(first.status).toBe(200);
    expect(await whoAmI(cookieFromResponse(first))).toBe(admin.userId);

    // Single use: neither the redeem nor the preview works again.
    expect((await redeem(token)).status).toBe(400);
    expect((await sendRequest(app, `/api/device-links/${encodeURIComponent(token)}`)).status).toBe(404);
  });

  it("lets teens and kids add their own devices", async () => {
    const { teen, kid } = await setup();
    expect((await makeLink(teen.cookie)).status).toBe(201);
    expect((await makeLink(kid.cookie)).status).toBe(201);
  });

  it("refuses unknown, expired and replaced links", async () => {
    const { family, parent } = await setup();
    expect((await redeem("not-a-real-token")).status).toBe(400);

    // Only the newest link works: making a second cancels the first.
    const older = tokenOf(((await (await makeLink(parent.cookie)).json()) as { url: string }).url);
    const newer = tokenOf(((await (await makeLink(parent.cookie)).json()) as { url: string }).url);
    expect((await redeem(older)).status).toBe(400);

    // Expiry: push the newer link's expiry into the past.
    await testDb.db
      .update(deviceLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(and(eq(deviceLinks.familyId, family.id), eq(deviceLinks.userId, parent.userId)));
    expect((await redeem(newer)).status).toBe(400);
  });

  it("can't be used by a suspended member", async () => {
    const { family, teen } = await setup();
    const token = tokenOf(((await (await makeLink(teen.cookie)).json()) as { url: string }).url);
    await testDb.db
      .update(users)
      .set({ status: "suspended" })
      .where(and(eq(users.id, teen.userId), eq(users.familyId, family.id)));
    expect((await redeem(token)).status).toBe(400);
  });

  it("needs a signed-in member", async () => {
    expect((await sendRequest(app, "/api/device-links", { json: {} })).status).toBe(401);
  });
});

describe("recovery links made by an admin", () => {
  it("lets an admin make a link for a teen or kid, which signs in as the child", async () => {
    const { admin, kid } = await setup();
    const response = await makeLink(admin.cookie, kid.userId);
    expect(response.status).toBe(201);
    const token = tokenOf(((await response.json()) as { url: string }).url);

    const preview = (await (await sendRequest(app, `/api/device-links/${encodeURIComponent(token)}`)).json()) as {
      madeBy: string | null;
      role: string;
    };
    expect(preview).toMatchObject({ madeBy: "Mom", role: "kid" });

    const redeemed = await redeem(token);
    expect(redeemed.status).toBe(200);
    expect(await whoAmI(cookieFromResponse(redeemed))).toBe(kid.userId);
  });

  it("doesn't let an admin make one for another parent", async () => {
    const { admin, parent } = await setup();
    expect((await makeLink(admin.cookie, parent.userId)).status).toBe(403);
  });

  it("doesn't let non-admins make links for anyone else", async () => {
    const { parent, teen, kid } = await setup();
    expect((await makeLink(parent.cookie, kid.userId)).status).toBe(403);
    expect((await makeLink(teen.cookie, kid.userId)).status).toBe(403);
    expect((await makeLink(kid.cookie, teen.userId)).status).toBe(403);
  });

  it("is scoped to the admin's own family", async () => {
    const mine = await setup();
    const theirs = await setup();
    expect((await makeLink(mine.admin.cookie, theirs.kid.userId)).status).toBe(404);
    expect((await makeLink(mine.admin.cookie, "not-a-uuid")).status).toBe(404);
  });
});

describe("new-device announcements", () => {
  it("tells the member, and pushes every parent when a kid adds a device", async () => {
    const { family, admin, parent, kid } = await setup();
    const token = tokenOf(((await (await makeLink(kid.cookie)).json()) as { url: string }).url);
    expect((await redeem(token)).status).toBe(200);

    const notices = await systemMessagesFor(family.id, kid.userId);
    expect(notices.some((body) => body.includes("A new device just signed in") && body.includes("Your parents have been told"))).toBe(true);

    const parentPushes = pushed.filter((p) => p.endpoint.endsWith(admin.userId) || p.endpoint.endsWith(parent.userId));
    expect(parentPushes).toHaveLength(2);
    expect(JSON.parse(parentPushes[0]!.payload)).toMatchObject({
      title: "Mia added a new device",
      url: `/parents/children/${kid.userId}`,
    });
  });

  it("skips the admin who made a recovery link, but tells the other parent", async () => {
    const { admin, parent, teen } = await setup();
    const token = tokenOf(((await (await makeLink(admin.cookie, teen.userId)).json()) as { url: string }).url);
    expect((await redeem(token)).status).toBe(200);

    const endpoints = pushed.map((p) => p.endpoint);
    expect(endpoints).toContain(`https://push.example/${parent.userId}`);
    expect(endpoints).not.toContain(`https://push.example/${admin.userId}`);
    expect(JSON.parse(pushed.find((p) => p.endpoint.endsWith(parent.userId))!.payload).body).toContain("made by Mom");
  });

  it("doesn't alert other parents when a parent adds their own device", async () => {
    const { family, admin, parent } = await setup();
    const token = tokenOf(((await (await makeLink(parent.cookie)).json()) as { url: string }).url);
    expect((await redeem(token)).status).toBe(200);

    expect(pushed.filter((p) => p.endpoint.endsWith(admin.userId))).toHaveLength(0);
    const notices = await systemMessagesFor(family.id, parent.userId);
    expect(notices.some((body) => body.includes("A new device just signed in"))).toBe(true);
  });
});

describe("device link history for parents", () => {
  it("shows a child's links to parents only, with their state", async () => {
    const { admin, parent, teen, kid } = await setup();
    const first = tokenOf(((await (await makeLink(kid.cookie)).json()) as { url: string }).url);
    expect((await redeem(first)).status).toBe(200);
    await makeLink(admin.cookie, kid.userId);

    const response = await sendRequest(app, `/api/device-links/members/${kid.userId}`, { cookie: parent.cookie });
    expect(response.status).toBe(200);
    const { links } = (await response.json()) as { links: { state: string; madeBy: string; madeBySelf: boolean }[] };
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ state: "open", madeBy: "Mom", madeBySelf: false });
    expect(links[1]).toMatchObject({ state: "used", madeBy: "Mia", madeBySelf: true });

    expect((await sendRequest(app, `/api/device-links/members/${kid.userId}`, { cookie: teen.cookie })).status).toBe(403);
    expect((await sendRequest(app, `/api/device-links/members/${kid.userId}`, { cookie: kid.cookie })).status).toBe(403);
  });

  it("is scoped to the parent's own family", async () => {
    const mine = await setup();
    const theirs = await setup();
    const response = await sendRequest(app, `/api/device-links/members/${theirs.kid.userId}`, { cookie: mine.admin.cookie });
    expect(response.status).toBe(404);
  });
});
