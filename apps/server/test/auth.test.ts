/**
 * Authentication end to end through the HTTP app: invite acceptance starts a
 * session, magic links sign parents in but never create accounts, admins alone
 * can invite, and suspended members are locked out.
 */
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { users } from "../src/db/schema/index.ts";
import { createInvite } from "../src/invites/service.ts";
import {
  createFamily,
  createTestDatabase,
  recordingMailer,
  testConfig,
  type TestDatabase,
} from "./helpers.ts";

const ORIGIN = "http://localhost:5173";

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;
let mailer: ReturnType<typeof recordingMailer>;

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  mailer = recordingMailer();
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, mailer), config });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Sends a request as a browser on our origin would, optionally with a session cookie. */
function request(path: string, init: { method?: string; json?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  if (init.cookie) headers.Cookie = init.cookie;
  return app.request(`${ORIGIN}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
}

/** Turns a response's Set-Cookie headers into a Cookie request header. */
function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** Creates an invite and accepts it over HTTP; returns the new member's session cookie. */
async function join(
  familyId: string,
  opts: { role: "parent" | "teen" | "kid"; handle: string; email?: string; admin?: boolean },
) {
  const { token } = await createInvite(testDb.db, {
    familyId,
    createdBy: null,
    role: opts.role,
    handle: opts.handle,
    displayName: opts.handle,
    ttlHours: 1,
    grantsAdmin: opts.admin ?? false,
  });
  const response = await request("/api/auth/invite/accept", {
    json: { token, ...(opts.email ? { email: opts.email } : {}) },
  });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

describe("invite acceptance", () => {
  it("signs the new member in", async () => {
    const family = await createFamily(testDb.db);
    const cookie = await join(family.id, { role: "kid", handle: "mia" });

    const me = await request("/api/me", { cookie });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ handle: "mia", role: "kid", isAdmin: false, familyName: "Test Family" });
  });

  it("rejects a bad token with a clear error code", async () => {
    const response = await request("/api/auth/invite/accept", { json: { token: "bogus" } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_invite" });
  });

  it("serves a public preview, and 404 once the invite is used", async () => {
    const family = await createFamily(testDb.db);
    const { token } = await createInvite(testDb.db, {
      familyId: family.id,
      createdBy: null,
      role: "parent",
      handle: "mom",
      displayName: "Mom",
      ttlHours: 1,
    });
    const preview = await request(`/api/invites/${token}`);
    expect(await preview.json()).toMatchObject({ handle: "mom", needsEmail: true });

    await request("/api/auth/invite/accept", { json: { token, email: "mom@example.com" } });
    expect((await request(`/api/invites/${token}`)).status).toBe(404);
  });
});

describe("creating invites over HTTP", () => {
  it("lets an admin parent invite into their own family", async () => {
    const family = await createFamily(testDb.db);
    const cookie = await join(family.id, { role: "parent", handle: "admin1", email: "a1@example.com", admin: true });

    const response = await request("/api/invites", {
      cookie,
      json: { role: "kid", handle: "Newkid", displayName: "New Kid" },
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { inviteUrl: string };
    expect(body.inviteUrl).toMatch(new RegExp(`^${ORIGIN}/invite/`));
  });

  it("refuses non-admins and signed-out callers", async () => {
    const family = await createFamily(testDb.db);
    const parentCookie = await join(family.id, { role: "parent", handle: "p2", email: "p2@example.com" });
    const teenCookie = await join(family.id, { role: "teen", handle: "t1" });
    const body = { role: "kid", handle: "sneaky", displayName: "S" };

    expect((await request("/api/invites", { cookie: parentCookie, json: body })).status).toBe(403);
    expect((await request("/api/invites", { cookie: teenCookie, json: body })).status).toBe(403);
    expect((await request("/api/invites", { json: body })).status).toBe(401);
  });

  it("rejects invalid handles", async () => {
    const family = await createFamily(testDb.db);
    const cookie = await join(family.id, { role: "parent", handle: "admin2", email: "a2@example.com", admin: true });
    const response = await request("/api/invites", {
      cookie,
      json: { role: "kid", handle: "everyone", displayName: "X" },
    });
    expect(response.status).toBe(400);
  });
});

describe("magic links", () => {
  /** Requests a magic link and returns the URL from the recorded email, if one was sent. */
  async function requestLink(email: string): Promise<string | undefined> {
    const before = mailer.sent.length;
    const response = await request("/api/auth/sign-in/magic-link", { json: { email, callbackURL: "/" } });
    expect(response.status).toBe(200);
    const sent = mailer.sent.slice(before).find((m) => m.to === email);
    return sent?.text.match(/https?:\/\/\S+/)?.[0];
  }

  it("signs an existing parent in", async () => {
    const family = await createFamily(testDb.db);
    await join(family.id, { role: "parent", handle: "linkdad", email: "linkdad@example.com" });

    const link = await requestLink("linkdad@example.com");
    expect(link).toBeDefined();
    const verify = await app.request(link!, { headers: { Origin: ORIGIN } });
    const cookie = cookieFrom(verify);

    const me = await request("/api/me", { cookie });
    expect(await me.json()).toMatchObject({ handle: "linkdad" });
  });

  it("never creates an account for an unknown email (invite-only)", async () => {
    const [before] = await testDb.db.select({ n: count() }).from(users);
    const link = await requestLink("stranger@example.com");
    if (link) await app.request(link, { headers: { Origin: ORIGIN } });
    const [after] = await testDb.db.select({ n: count() }).from(users);
    expect(after?.n).toBe(before?.n);
  });

  it("never emails a kid's placeholder address", async () => {
    const family = await createFamily(testDb.db);
    await join(family.id, { role: "kid", handle: "nomail" });
    const [kid] = await testDb.db.select().from(users).where(eq(users.handle, "nomail"));
    expect(await requestLink(kid!.email)).toBeUndefined();
  });
});

describe("suspension", () => {
  it("locks a suspended member out immediately and blocks new sessions", async () => {
    const family = await createFamily(testDb.db);
    const cookie = await join(family.id, { role: "parent", handle: "susp", email: "susp@example.com" });
    await testDb.db.update(users).set({ status: "suspended" }).where(eq(users.handle, "susp"));

    // Existing session no longer works.
    expect((await request("/api/me", { cookie })).status).toBe(401);

    // And signing in again does not produce a working session.
    const before = mailer.sent.length;
    await request("/api/auth/sign-in/magic-link", { json: { email: "susp@example.com", callbackURL: "/" } });
    const link = mailer.sent.slice(before)[0]?.text.match(/https?:\/\/\S+/)?.[0];
    expect(link).toBeDefined();
    const verify = await app.request(link!, { headers: { Origin: ORIGIN } });
    expect(verify.headers.getSetCookie().some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    expect((await request("/api/me", { cookie: cookieFrom(verify) })).status).toBe(401);
  });
});
