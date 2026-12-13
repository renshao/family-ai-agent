/**
 * Approvals (src/approvals/**, routes/approvals.ts): who may request, list and
 * decide; the built-in handlers (extra time → grant, handle change); rollback
 * when a handler fails; notifications; and family scoping.
 */
import { defaultPolicyConfig } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { extraTimeExpiry, extraTurnsExpiry } from "../src/approvals/builtin-handlers.ts";
import type { ApprovalHandler } from "../src/approvals/handlers.ts";
import { createApproval } from "../src/approvals/service.ts";
import { createAuth } from "../src/auth/auth.ts";
import {
  approvals,
  familyFacts,
  familyHandles,
  messages,
  policyGrants,
  pushSubscriptions,
  usageDaily,
  users,
} from "../src/db/schema/index.ts";
import { localDateFor } from "../src/policy/local-time.ts";
import type { PushSend } from "../src/push/web-push.ts";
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
/** Payloads pushed by the fake web-push sender. */
const pushed: { endpoint: string; payload: string }[] = [];

/**
 * A calendar handler stub that writes a row, then fails, to prove the whole
 * decision transaction rolls back.
 */
const failingCalendarHandler: ApprovalHandler = async (tx, approval) => {
  await tx.insert(familyFacts).values({
    familyId: approval.familyId,
    content: "written by a handler that then fails",
    audience: [approval.requestedBy!],
  });
  throw new Error("The calendar server refused the event.");
};

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  const pushSend: PushSend = async (target, payload) => {
    pushed.push({ endpoint: target.endpoint, payload });
  };
  app = createApp({
    db: testDb.db,
    auth: createAuth(testDb.db, config, recordingMailer()),
    config,
    pushSend,
    approvalHandlers: { calendar_event: failingCalendarHandler },
  });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Counter so every family gets unique handles and emails. */
let familyCounter = 0;

/** A family with an admin parent, a non-admin parent, a teen and a kid. */
async function setup() {
  familyCounter += 1;
  const n = familyCounter;
  const family = await createFamily(testDb.db, `Family ${n}`);
  const join = (role: "parent" | "teen" | "kid", handle: string, admin = false) =>
    joinFamily(app, testDb.db, family.id, { role, handle, admin, email: role === "parent" ? `${handle}${n}@example.com` : undefined });
  return {
    family,
    admin: await join("parent", "mom", true),
    parent: await join("parent", "dad"),
    teen: await join("teen", "leo"),
    kid: await join("kid", "mia"),
  };
}

/** Body of a kid's "30 more minutes" request. */
const moreMinutes = { kind: "extra_time", payload: { grantKind: "extra_time", amount: 30, reason: "Science project" } };

describe("creating requests", () => {
  it("lets a kid ask for more time for themselves and pushes the parents", async () => {
    const { family, admin, kid } = await setup();
    await testDb.db.insert(pushSubscriptions).values({
      familyId: family.id,
      userId: admin.userId,
      endpoint: `https://push.example/${admin.userId}`,
      p256dh: "key",
      auth: "auth",
    });
    pushed.length = 0;

    const response = await sendRequest(app, "/api/approvals", { cookie: kid.cookie, json: moreMinutes });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; requestedBy: string; status: string };
    expect(body).toMatchObject({ requestedBy: kid.userId, status: "pending" });

    // The push is sent after commit, without blocking the response.
    await expect.poll(() => pushed.length).toBe(1);
    const payload = JSON.parse(pushed[0]!.payload) as { title: string; body: string; url: string };
    expect(payload).toMatchObject({ title: "mia is asking", url: "/parents/approvals" });
    expect(payload.body).toContain("30 more minutes tonight");
  });

  it("can't be made for someone else: unknown fields are rejected", async () => {
    const { kid, teen } = await setup();
    const response = await sendRequest(app, "/api/approvals", {
      cookie: kid.cookie,
      json: { ...moreMinutes, requestedBy: teen.userId },
    });
    expect(response.status).toBe(400);
  });

  it("is only for teens and kids", async () => {
    const { admin } = await setup();
    const response = await sendRequest(app, "/api/approvals", { cookie: admin.cookie, json: moreMinutes });
    expect(response.status).toBe(403);
  });

  it("allows one pending request per kind", async () => {
    const { teen } = await setup();
    expect((await sendRequest(app, "/api/approvals", { cookie: teen.cookie, json: moreMinutes })).status).toBe(201);
    const second = await sendRequest(app, "/api/approvals", { cookie: teen.cookie, json: moreMinutes });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("already_pending");
    // A different kind is fine.
    const handle = await sendRequest(app, "/api/approvals", {
      cookie: teen.cookie,
      json: { kind: "handle_change", payload: { newHandle: "leo_the_great" } },
    });
    expect(handle.status).toBe(201);
  });

  it("bounds amounts like grants", async () => {
    const { kid } = await setup();
    const tooManyTurns = await sendRequest(app, "/api/approvals", {
      cookie: kid.cookie,
      json: { kind: "extra_time", payload: { grantKind: "extra_turns", amount: 500 } },
    });
    expect(tooManyTurns.status).toBe(400);
    const tooLong = await sendRequest(app, "/api/approvals", {
      cookie: kid.cookie,
      json: { kind: "extra_time", payload: { grantKind: "extra_time", amount: 24 * 60 } },
    });
    expect(tooLong.status).toBe(400);
  });

  it("refuses a handle that is already taken", async () => {
    const { kid } = await setup();
    const response = await sendRequest(app, "/api/approvals", {
      cookie: kid.cookie,
      json: { kind: "handle_change", payload: { newHandle: "leo" } },
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe("handle_taken");
  });

  it("refuses calendar proposals over the API (only the agent makes those)", async () => {
    const { kid } = await setup();
    const response = await sendRequest(app, "/api/approvals", {
      cookie: kid.cookie,
      json: {
        kind: "calendar_event",
        payload: { title: "Party", start: "2026-12-20T10:00:00Z", end: "2026-12-20T12:00:00Z", allDay: false },
      },
    });
    expect(response.status).toBe(400);
  });
});

describe("listing", () => {
  it("shows parents the family's requests and children only their own, never another family's", async () => {
    const a = await setup();
    const b = await setup();
    await sendRequest(app, "/api/approvals", { cookie: a.kid.cookie, json: moreMinutes });
    await sendRequest(app, "/api/approvals", { cookie: a.teen.cookie, json: moreMinutes });
    await sendRequest(app, "/api/approvals", { cookie: b.kid.cookie, json: moreMinutes });

    const list = async (cookie: string) =>
      ((await (await sendRequest(app, "/api/approvals", { cookie })).json()) as { approvals: { requestedBy: string }[] })
        .approvals;

    const parentView = await list(a.parent.cookie);
    expect(parentView.map((x) => x.requestedBy).sort()).toEqual([a.teen.userId, a.kid.userId].sort());
    expect((await list(a.kid.cookie)).map((x) => x.requestedBy)).toEqual([a.kid.userId]);
    expect((await list(b.admin.cookie)).map((x) => x.requestedBy)).toEqual([b.kid.userId]);
  });
});

/** Creates a kid request and returns its id. */
async function kidRequest(cookie: string, json: unknown = moreMinutes): Promise<string> {
  const response = await sendRequest(app, "/api/approvals", { cookie, json });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Posts a decision. */
function decide(cookie: string, id: string, decision: "approve" | "deny") {
  return sendRequest(app, `/api/approvals/${id}/decision`, { cookie, json: { decision } });
}

describe("deciding", () => {
  it("is for admin parents only", async () => {
    const { kid, parent, teen } = await setup();
    const id = await kidRequest(kid.cookie);
    expect((await decide(kid.cookie, id, "approve")).status).toBe(403);
    expect((await decide(teen.cookie, id, "approve")).status).toBe(403);
    expect((await decide(parent.cookie, id, "approve")).status).toBe(403);
  });

  it("can't touch another family's requests", async () => {
    const a = await setup();
    const b = await setup();
    const id = await kidRequest(a.kid.cookie);
    expect((await decide(b.admin.cookie, id, "approve")).status).toBe(404);
    const [row] = await testDb.db.select().from(approvals).where(eq(approvals.id, id));
    expect(row?.status).toBe("pending");
  });

  it("approving extra turns creates a grant that ends at local midnight, and tells the kid", async () => {
    const { family, admin, kid } = await setup();
    const id = await kidRequest(kid.cookie, {
      kind: "extra_time",
      payload: { grantKind: "extra_turns", amount: 10, reason: "Homework" },
    });
    const response = await decide(admin.cookie, id, "approve");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "approved", decidedBy: admin.userId });

    const grants = await testDb.db.select().from(policyGrants).where(eq(policyGrants.approvalId, id));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ userId: kid.userId, kind: "extra_turns", amount: 10, familyId: family.id });
    // Expires at the end of the family-local day.
    expect(grants[0]!.expiresAt.getTime()).toBe(extraTurnsExpiry(family.timezone, new Date()).getTime());
    expect(localDateFor(family.timezone, new Date(grants[0]!.expiresAt.getTime() - 1))).toBe(
      localDateFor(family.timezone, new Date()),
    );

    // The kid finds the answer in their agent chat.
    const notices = await testDb.db
      .select({ body: messages.body })
      .from(messages)
      .where(and(eq(messages.familyId, family.id), eq(messages.senderKind, "system")));
    expect(notices.map((m) => m.body)).toContain("mom said yes: 10 more turns today.");

    // Deciding twice is refused.
    expect((await decide(admin.cookie, id, "deny")).status).toBe(409);
  });

  it("denying records the decision and grants nothing", async () => {
    const { admin, kid } = await setup();
    const id = await kidRequest(kid.cookie);
    const response = await decide(admin.cookie, id, "deny");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "denied" });
    expect(await testDb.db.select().from(policyGrants).where(eq(policyGrants.approvalId, id))).toHaveLength(0);
  });

  it("approving a handle change updates the member and the registry together", async () => {
    const { family, admin, kid } = await setup();
    const id = await kidRequest(kid.cookie, { kind: "handle_change", payload: { newHandle: "Mia_B" } });
    expect((await decide(admin.cookie, id, "approve")).status).toBe(200);

    const [user] = await testDb.db.select({ handle: users.handle }).from(users).where(eq(users.id, kid.userId));
    expect(user?.handle).toBe("mia_b");
    const registry = await testDb.db
      .select({ handle: familyHandles.handle })
      .from(familyHandles)
      .where(and(eq(familyHandles.familyId, family.id), eq(familyHandles.ownerId, kid.userId)));
    expect(registry).toEqual([{ handle: "mia_b" }]);
  });

  it("refuses a handle that was taken meanwhile, and leaves the request pending", async () => {
    const { family, admin, kid, teen } = await setup();
    const id = await kidRequest(kid.cookie, { kind: "handle_change", payload: { newHandle: "starfish" } });
    // The teen gets the handle first.
    const teenRequest = await kidRequest(teen.cookie, { kind: "handle_change", payload: { newHandle: "starfish" } }).catch(
      () => null,
    );
    expect(teenRequest).not.toBeNull();
    expect((await decide(admin.cookie, teenRequest!, "approve")).status).toBe(200);

    const response = await decide(admin.cookie, id, "approve");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "action_failed", message: "@starfish is already taken in this family." });
    const [row] = await testDb.db.select().from(approvals).where(eq(approvals.id, id));
    expect(row?.status).toBe("pending");
    const [user] = await testDb.db.select({ handle: users.handle }).from(users).where(eq(users.id, kid.userId));
    expect(user?.handle).toBe("mia");
    expect(family.id).toBeTruthy();
  });

  it("rolls everything back when a handler fails", async () => {
    const { family, admin, kid } = await setup();
    const row = await createApproval(testDb.db, {
      familyId: family.id,
      kind: "calendar_event",
      requestedBy: kid.userId,
      payload: { title: "Sleepover", start: "2026-12-20T18:00:00-08:00", end: "2026-12-21T10:00:00-08:00", allDay: false },
    });
    const response = await decide(admin.cookie, row.id, "approve");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ message: "The calendar server refused the event." });

    const [after] = await testDb.db.select().from(approvals).where(eq(approvals.id, row.id));
    expect(after).toMatchObject({ status: "pending", decidedBy: null, decidedAt: null });
    // The handler's own write was rolled back too.
    expect(await testDb.db.select().from(familyFacts).where(eq(familyFacts.familyId, family.id))).toHaveLength(0);

    // Denying still works.
    expect((await decide(admin.cookie, row.id, "deny")).status).toBe(200);
  });
});

describe("approvals without an injected handler", () => {
  it("can't approve a kind with no handler, but can deny it", async () => {
    const config = testConfig(testDb.url);
    const plainApp = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, pushSend: null });
    const { family, admin, kid } = await setup();
    const row = await createApproval(testDb.db, {
      familyId: family.id,
      kind: "calendar_event",
      requestedBy: kid.userId,
      payload: { title: "Dentist", start: "2026-12-21T09:00:00-08:00", end: "2026-12-21T10:00:00-08:00", allDay: false },
    });
    const approve = await sendRequest(plainApp, `/api/approvals/${row.id}/decision`, {
      cookie: admin.cookie,
      json: { decision: "approve" },
    });
    expect(approve.status).toBe(409);
    const deny = await sendRequest(plainApp, `/api/approvals/${row.id}/decision`, {
      cookie: admin.cookie,
      json: { decision: "deny" },
    });
    expect(deny.status).toBe(200);
  });
});

describe("createApproval (used by the calendar tool)", () => {
  it("validates the payload per kind and the requester's family", async () => {
    const a = await setup();
    const b = await setup();
    await expect(
      createApproval(testDb.db, { familyId: a.family.id, kind: "calendar_event", requestedBy: a.kid.userId, payload: { title: "" } }),
    ).rejects.toMatchObject({ code: "invalid_payload" });
    await expect(
      createApproval(testDb.db, {
        familyId: a.family.id,
        kind: "handle_change",
        requestedBy: b.kid.userId,
        payload: { newHandle: "someone" },
      }),
    ).rejects.toMatchObject({ code: "member_not_found" });
  });
});

describe("grant expiry", () => {
  const timezone = "America/Los_Angeles";
  const kidQuietHours = defaultPolicyConfig("kid").access.quietHours;

  it("extra minutes last until tonight's quiet hours end", () => {
    // Monday 2026-12-14 10:00 local (PST, UTC-8): the Monday window 20:30–07:00 ends Tuesday 07:00.
    expect(extraTimeExpiry(timezone, kidQuietHours, new Date("2026-12-14T18:00:00Z")).toISOString()).toBe(
      "2026-12-15T15:00:00.000Z",
    );
    // Monday 23:00, during quiet hours: the same window.
    expect(extraTimeExpiry(timezone, kidQuietHours, new Date("2026-12-15T07:00:00Z")).toISOString()).toBe(
      "2026-12-15T15:00:00.000Z",
    );
    // Tuesday 02:00, the morning part of Monday's window.
    expect(extraTimeExpiry(timezone, kidQuietHours, new Date("2026-12-15T10:00:00Z")).toISOString()).toBe(
      "2026-12-15T15:00:00.000Z",
    );
    // Friday 10:00: the weekend window 21:30–08:00 ends Saturday 08:00.
    expect(extraTimeExpiry(timezone, kidQuietHours, new Date("2026-12-18T18:00:00Z")).toISOString()).toBe(
      "2026-12-19T16:00:00.000Z",
    );
  });

  it("without quiet hours, extra minutes lapse at the end of the day", () => {
    const none = defaultPolicyConfig("parent").access.quietHours;
    expect(extraTimeExpiry(timezone, none, new Date("2026-12-14T18:00:00Z")).toISOString()).toBe(
      "2026-12-15T08:00:00.000Z",
    );
  });
});

describe("GET /api/access/me", () => {
  it("tells a kid where they stand, including grants", async () => {
    const { family, kid } = await setup();
    await testDb.db.insert(usageDaily).values({
      userId: kid.userId,
      familyId: family.id,
      localDate: localDateFor(family.timezone, new Date()),
      turns: 30,
    });
    const before = (await (await sendRequest(app, "/api/access/me", { cookie: kid.cookie })).json()) as Record<string, unknown>;
    expect(before).toMatchObject({ turnsUsedToday: 30, dailyTurnLimit: 30, extraTurns: 0, turnLimitReached: true });

    await testDb.db.insert(policyGrants).values({
      familyId: family.id,
      userId: kid.userId,
      kind: "extra_turns",
      amount: 5,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const after = (await (await sendRequest(app, "/api/access/me", { cookie: kid.cookie })).json()) as Record<string, unknown>;
    expect(after).toMatchObject({ extraTurns: 5, turnLimitReached: false });
    expect(after).not.toHaveProperty("dailyCostCapUsd");
  });
});
