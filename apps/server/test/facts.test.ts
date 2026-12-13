/**
 * Family facts routes (src/routes/facts.ts): parents only, audiences limited
 * to the family, and no access to another family's facts.
 */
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
async function join(familyId: string, role: "parent" | "teen" | "kid", handle: string) {
  const { token } = await createInvite(testDb.db, {
    familyId,
    createdBy: null,
    role,
    handle,
    displayName: handle,
    ttlHours: 1,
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

describe("family facts", () => {
  it("lets a parent create, list, edit and delete facts", async () => {
    const family = await createFamily(testDb.db);
    const mom = await join(family.id, "parent", "mom");
    const kid = await join(family.id, "kid", "mia");

    const created = await request("/api/facts", {
      cookie: mom.cookie,
      json: { content: "Soccer is on Tuesdays.", category: "Schedule", audience: [mom.id, kid.id] },
    });
    expect(created.status).toBe(201);
    const fact = (await created.json()) as { id: string; category: string };
    expect(fact.category).toBe("schedule");

    const edited = await request(`/api/facts/${fact.id}`, {
      method: "PUT",
      cookie: mom.cookie,
      json: { content: "Soccer is on Wednesdays.", audience: [mom.id] },
    });
    expect(edited.status).toBe(200);

    const list = (await (await request("/api/facts", { cookie: mom.cookie })).json()) as {
      facts: { content: string; audience: string[] }[];
    };
    expect(list.facts).toEqual([expect.objectContaining({ content: "Soccer is on Wednesdays.", audience: [mom.id] })]);

    expect((await request(`/api/facts/${fact.id}`, { method: "DELETE", cookie: mom.cookie })).status).toBe(200);
    expect((await request(`/api/facts/${fact.id}`, { method: "DELETE", cookie: mom.cookie })).status).toBe(404);
  });

  it("refuses teens and kids", async () => {
    const family = await createFamily(testDb.db);
    const teen = await join(family.id, "teen", "sam");
    expect((await request("/api/facts", { cookie: teen.cookie })).status).toBe(403);
    expect(
      (await request("/api/facts", { cookie: teen.cookie, json: { content: "x", audience: [teen.id] } })).status,
    ).toBe(403);
  });

  it("refuses audiences outside the family, and empty audiences", async () => {
    const family = await createFamily(testDb.db);
    const mom = await join(family.id, "parent", "mom");
    const otherFamily = await createFamily(testDb.db, "Other");
    const stranger = await join(otherFamily.id, "kid", "zed");

    const outside = await request("/api/facts", {
      cookie: mom.cookie,
      json: { content: "x", audience: [mom.id, stranger.id] },
    });
    expect(outside.status).toBe(400);
    expect(((await outside.json()) as { error: string }).error).toBe("invalid_audience");

    const empty = await request("/api/facts", { cookie: mom.cookie, json: { content: "x", audience: [] } });
    expect(empty.status).toBe(400);
  });

  it("never shows or changes another family's facts", async () => {
    const familyA = await createFamily(testDb.db, "A");
    const momA = await join(familyA.id, "parent", "moma");
    const familyB = await createFamily(testDb.db, "B");
    const momB = await join(familyB.id, "parent", "momb");

    const created = await request("/api/facts", { cookie: momA.cookie, json: { content: "Secret", audience: [momA.id] } });
    const fact = (await created.json()) as { id: string };

    const listB = (await (await request("/api/facts", { cookie: momB.cookie })).json()) as { facts: unknown[] };
    expect(listB.facts).toEqual([]);
    const edit = await request(`/api/facts/${fact.id}`, {
      method: "PUT",
      cookie: momB.cookie,
      json: { content: "Hacked", audience: [momB.id] },
    });
    expect(edit.status).toBe(404);
    expect((await request(`/api/facts/${fact.id}`, { method: "DELETE", cookie: momB.cookie })).status).toBe(404);
    expect((await request("/api/facts/not-a-uuid", { method: "DELETE", cookie: momB.cookie })).status).toBe(404);
  });
});
