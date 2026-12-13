/**
 * Policy routes (src/routes/policies.ts): own policy for everyone, member
 * policies and grants for admins only, hard floors enforced over HTTP, and no
 * access across families.
 */
import { defaultPolicyConfig } from "@family-ai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createInvite } from "../src/invites/service.ts";
import { createFamily, createTestDatabase, recordingMailer, testConfig, type TestDatabase } from "./helpers.ts";

const ORIGIN = "http://localhost:5173";

let testDb: TestDatabase;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Sends a same-origin request with an optional session cookie. */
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

/** Joins `familyId` through an invite; returns the session cookie and user id. */
async function join(familyId: string, role: "parent" | "teen" | "kid", handle: string, admin = false) {
  const { token } = await createInvite(testDb.db, {
    familyId,
    createdBy: null,
    role,
    handle,
    displayName: handle,
    ttlHours: 1,
    grantsAdmin: admin,
  });
  const response = await request("/api/auth/invite/accept", {
    json: { token, ...(role === "parent" ? { email: `${handle}-${familyId}@example.com` } : {}) },
  });
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const me = (await (await request("/api/me", { cookie })).json()) as { id: string };
  return { cookie, id: me.id };
}

/** A family with an admin parent, a non-admin parent, a teen and a kid, all joined over HTTP. */
async function setup() {
  const family = await createFamily(testDb.db);
  return {
    family,
    admin: await join(family.id, "parent", "mom", true),
    parent: await join(family.id, "parent", "dad"),
    teen: await join(family.id, "teen", "leo"),
    kid: await join(family.id, "kid", "mia"),
  };
}

/** An expiry one hour from now (the route validates against the real clock). */
const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

describe("GET /api/policies/me", () => {
  it("shows a teen their policy and what their parents see", async () => {
    const { teen } = await setup();
    const response = await request("/api/policies/me", { cookie: teen.cookie });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      role: "teen",
      config: defaultPolicyConfig("teen"),
      parentVisibility: "Your parents see: flagged messages and a weekly usage summary.",
    });
  });

  it("has no parent-visibility sentence for parents", async () => {
    const { parent } = await setup();
    const body = (await (await request("/api/policies/me", { cookie: parent.cookie })).json()) as {
      parentVisibility: unknown;
    };
    expect(body.parentVisibility).toBeNull();
  });

  it("requires a session", async () => {
    expect((await request("/api/policies/me")).status).toBe(401);
  });
});

describe("member policies", () => {
  it("lets an admin read and update a member's policy", async () => {
    const { admin, kid } = await setup();
    const read = await request(`/api/policies/members/${kid.id}`, { cookie: admin.cookie });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ userId: kid.id, role: "kid", name: "Kid default", version: 1, usingRoleDefault: false });

    const config = defaultPolicyConfig("kid");
    config.access.dailyTurnLimit = 10;
    const updated = await request(`/api/policies/members/${kid.id}`, { method: "PUT", cookie: admin.cookie, json: { config } });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ version: 2, config: { access: { dailyTurnLimit: 10 } } });

    // The kid sees the change.
    const mine = (await (await request("/api/policies/me", { cookie: kid.cookie })).json()) as {
      config: { access: { dailyTurnLimit: number } };
    };
    expect(mine.config.access.dailyTurnLimit).toBe(10);
  });

  it("rejects floor violations for minors with 400 and issues, and allows them for parents", async () => {
    const { admin, kid, teen, parent } = await setup();
    const kidConfig = defaultPolicyConfig("kid");
    kidConfig.tools.webSearch = "open";
    kidConfig.tools.calendar = "write";
    const kidResponse = await request(`/api/policies/members/${kid.id}`, {
      method: "PUT",
      cookie: admin.cookie,
      json: { config: kidConfig },
    });
    expect(kidResponse.status).toBe(400);
    const kidBody = (await kidResponse.json()) as { error: string; issues: { path: string[] }[] };
    expect(kidBody.error).toBe("invalid_policy");
    expect(kidBody.issues.map((issue) => issue.path.join("."))).toEqual(["tools.webSearch", "tools.calendar"]);

    const teenConfig = defaultPolicyConfig("teen");
    teenConfig.content.categories.selfHarm = "allow";
    expect(
      (await request(`/api/policies/members/${teen.id}`, { method: "PUT", cookie: admin.cookie, json: { config: teenConfig } }))
        .status,
    ).toBe(400);

    const parentConfig = defaultPolicyConfig("parent");
    parentConfig.content.categories.selfHarm = "allow";
    expect(
      (await request(`/api/policies/members/${parent.id}`, { method: "PUT", cookie: admin.cookie, json: { config: parentConfig } }))
        .status,
    ).toBe(200);
  });

  it("rejects malformed bodies", async () => {
    const { admin, kid } = await setup();
    const response = await request(`/api/policies/members/${kid.id}`, { method: "PUT", cookie: admin.cookie, json: { config: {} } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  });

  it("refuses non-admins, including the member themself", async () => {
    const { parent, teen, kid } = await setup();
    const config = defaultPolicyConfig("kid");
    expect((await request(`/api/policies/members/${kid.id}`, { cookie: parent.cookie })).status).toBe(403);
    expect((await request(`/api/policies/members/${kid.id}`, { cookie: kid.cookie })).status).toBe(403);
    expect(
      (await request(`/api/policies/members/${kid.id}`, { method: "PUT", cookie: kid.cookie, json: { config } })).status,
    ).toBe(403);
    expect(
      (await request(`/api/policies/members/${teen.id}/grants`, {
        cookie: teen.cookie,
        json: { kind: "extra_turns", amount: 5, expiresAt: inOneHour() },
      })).status,
    ).toBe(403);
  });

  it("answers 404 across families and for malformed ids", async () => {
    const mine = await setup();
    const theirs = await setup();
    const config = defaultPolicyConfig("kid");
    expect((await request(`/api/policies/members/${theirs.kid.id}`, { cookie: mine.admin.cookie })).status).toBe(404);
    expect(
      (await request(`/api/policies/members/${theirs.kid.id}`, { method: "PUT", cookie: mine.admin.cookie, json: { config } }))
        .status,
    ).toBe(404);
    expect(
      (await request(`/api/policies/members/${theirs.kid.id}/grants`, {
        cookie: mine.admin.cookie,
        json: { kind: "extra_turns", amount: 5, expiresAt: inOneHour() },
      })).status,
    ).toBe(404);
    expect((await request("/api/policies/members/not-a-uuid", { cookie: mine.admin.cookie })).status).toBe(404);
  });
});

describe("grants", () => {
  it("lets an admin grant extra turns or time", async () => {
    const { admin, kid } = await setup();
    const expiresAt = inOneHour();
    const response = await request(`/api/policies/members/${kid.id}/grants`, {
      cookie: admin.cookie,
      json: { kind: "extra_time", amount: 30, expiresAt },
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      userId: kid.id,
      kind: "extra_time",
      amount: 30,
      expiresAt: new Date(expiresAt).toISOString(),
      approvalId: null,
    });
  });

  it("picks the expiry in the family's time zone when none is given", async () => {
    const { admin, kid } = await setup();
    const path = `/api/policies/members/${kid.id}/grants`;
    const turns = await request(path, { cookie: admin.cookie, json: { kind: "extra_turns", amount: 5 } });
    expect(turns.status).toBe(201);
    const turnsExpiry = new Date(((await turns.json()) as { expiresAt: string }).expiresAt);
    // Local midnight in the test family's zone (America/Los_Angeles): within the next day.
    expect(turnsExpiry.getTime()).toBeGreaterThan(Date.now());
    expect(turnsExpiry.getTime() - Date.now()).toBeLessThanOrEqual(25 * 60 * 60 * 1000);
    const localTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Los_Angeles",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(turnsExpiry);
    expect(localTime).toBe("00:00");

    const time = await request(path, { cookie: admin.cookie, json: { kind: "extra_time", amount: 30 } });
    expect(time.status).toBe(201);
  });

  it("validates amount and expiry", async () => {
    const { admin, kid } = await setup();
    const path = `/api/policies/members/${kid.id}/grants`;
    expect((await request(path, { cookie: admin.cookie, json: { kind: "extra_time", amount: 10_000, expiresAt: inOneHour() } })).status).toBe(400);
    expect((await request(path, { cookie: admin.cookie, json: { kind: "extra_turns", amount: 0, expiresAt: inOneHour() } })).status).toBe(400);
    expect(
      (await request(path, { cookie: admin.cookie, json: { kind: "extra_turns", amount: 5, expiresAt: "2000-01-01T00:00:00Z" } })).status,
    ).toBe(400);
    expect((await request(path, { cookie: admin.cookie, json: { kind: "more_cake", amount: 5, expiresAt: inOneHour() } })).status).toBe(400);
  });
});
