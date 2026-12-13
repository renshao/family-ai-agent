/**
 * Agent profile routes (routes/agent.ts): parents read, admins edit, persona
 * and name are bounded, handle changes go through the family registry, and
 * nothing crosses families.
 */
import { PERSONA_MAX_LENGTH } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { agents, familyHandles } from "../src/db/schema/index.ts";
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

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, pushSend: null });
});
afterAll(async () => {
  await testDb?.drop();
});

let familyCounter = 0;

/** A family with an admin parent, a non-admin parent and a kid. */
async function setup() {
  familyCounter += 1;
  const family = await createFamily(testDb.db, `Family ${familyCounter}`);
  return {
    family,
    admin: await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", admin: true, email: `mom${familyCounter}@example.com` }),
    parent: await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "dad", email: `dad${familyCounter}@example.com` }),
    kid: await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia" }),
  };
}

/** A valid update body. */
const update = { name: "Pip", handle: "pip", personaPrompt: "Cheerful, loves puns, calls everyone by name." };

describe("/api/agent", () => {
  it("lets parents read and only admins change the profile", async () => {
    const { admin, parent, kid } = await setup();
    const read = await sendRequest(app, "/api/agent", { cookie: parent.cookie });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ name: "Sage", handle: "sage", personaPrompt: "" });

    expect((await sendRequest(app, "/api/agent", { cookie: kid.cookie })).status).toBe(403);
    expect((await sendRequest(app, "/api/agent", { method: "PUT", cookie: parent.cookie, json: update })).status).toBe(403);
    expect((await sendRequest(app, "/api/agent", { method: "PUT", cookie: kid.cookie, json: update })).status).toBe(403);

    const saved = await sendRequest(app, "/api/agent", { method: "PUT", cookie: admin.cookie, json: update });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject(update);
  });

  it("moves the handle in the registry too, and refuses a member's handle", async () => {
    const { family, admin } = await setup();
    await sendRequest(app, "/api/agent", { method: "PUT", cookie: admin.cookie, json: update });
    const registry = await testDb.db
      .select({ handle: familyHandles.handle })
      .from(familyHandles)
      .where(and(eq(familyHandles.familyId, family.id), eq(familyHandles.ownerKind, "agent")));
    expect(registry).toEqual([{ handle: "pip" }]);

    const taken = await sendRequest(app, "/api/agent", { method: "PUT", cookie: admin.cookie, json: { ...update, handle: "mia" } });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { error: string }).error).toBe("handle_taken");
    // Nothing changed: the name stays as saved before.
    const [agent] = await testDb.db.select().from(agents).where(eq(agents.familyId, family.id));
    expect(agent).toMatchObject({ handle: "pip", name: "Pip" });
  });

  it("bounds the persona and the name, and rejects reserved handles", async () => {
    const { admin } = await setup();
    const long = await sendRequest(app, "/api/agent", {
      method: "PUT",
      cookie: admin.cookie,
      json: { ...update, personaPrompt: "x".repeat(PERSONA_MAX_LENGTH + 1) },
    });
    expect(long.status).toBe(400);
    expect(
      (await sendRequest(app, "/api/agent", { method: "PUT", cookie: admin.cookie, json: { ...update, name: "" } })).status,
    ).toBe(400);
    expect(
      (await sendRequest(app, "/api/agent", { method: "PUT", cookie: admin.cookie, json: { ...update, handle: "admin" } })).status,
    ).toBe(400);
    const max = await sendRequest(app, "/api/agent", {
      method: "PUT",
      cookie: admin.cookie,
      json: { ...update, personaPrompt: "y".repeat(PERSONA_MAX_LENGTH) },
    });
    expect(max.status).toBe(200);
  });

  it("only ever edits the caller's own family's agent", async () => {
    const a = await setup();
    const b = await setup();
    await sendRequest(app, "/api/agent", { method: "PUT", cookie: a.admin.cookie, json: update });
    const [other] = await testDb.db.select().from(agents).where(eq(agents.familyId, b.family.id));
    expect(other).toMatchObject({ name: "Sage", handle: "sage" });
  });
});
