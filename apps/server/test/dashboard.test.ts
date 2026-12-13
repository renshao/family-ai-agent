/**
 * Parent dashboard (src/dashboard/**, routes/dashboard.ts): parents only,
 * family scoping, usage, flagged items with review, the audit log, and
 * reading a child's conversations under `parentVisibility` full /
 * flagged_only / none, including the per-owner rule in group chats.
 */
import { defaultPolicyConfig, type MessageStatus, type ParentVisibility } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { revealMessages, type OwnerOversight } from "../src/dashboard/visibility.ts";
import {
  agentTurns,
  conversationMembers,
  conversations,
  messages,
  moderationEvents,
  toolCalls,
  usageDaily,
  users,
} from "../src/db/schema/index.ts";
import { localDateFor } from "../src/policy/local-time.ts";
import { updateMemberPolicy } from "../src/policy/service.ts";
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

/** A family with an admin parent (mom), a non-admin parent (dad), a teen (leo, flagged_only) and a kid (mia, full). */
async function setup() {
  familyCounter += 1;
  const n = familyCounter;
  const family = await createFamily(testDb.db, `Family ${n}`);
  const join = (role: "parent" | "teen" | "kid", handle: string, admin = false) =>
    joinFamily(app, testDb.db, family.id, { role, handle, admin, email: role === "parent" ? `${handle}${n}@example.com` : undefined });
  return {
    family,
    mom: await join("parent", "mom", true),
    dad: await join("parent", "dad"),
    teen: await join("teen", "leo"),
    kid: await join("kid", "mia"),
  };
}

/** Creates a conversation with members (all current). */
async function conversation(familyId: string, kind: "agent_dm" | "group", memberIds: string[], title: string | null = null) {
  const [row] = await testDb.db
    .insert(conversations)
    .values({ familyId, kind, title, agentMode: kind === "agent_dm" ? "always" : "mention", createdBy: memberIds[0]! })
    .returning();
  await testDb.db.insert(conversationMembers).values(memberIds.map((userId) => ({ conversationId: row!.id, userId, familyId })));
  return row!;
}

/** Creates a turn triggered by `userId`. */
async function turn(familyId: string, conversationId: string, userId: string) {
  const [row] = await testDb.db
    .insert(agentTurns)
    .values({ familyId, conversationId, triggeredByUserId: userId, policySnapshot: { strictestRole: "kid" }, status: "completed", model: "test/model", costMicros: 1200 })
    .returning();
  return row!;
}

/** Inserts a message. */
async function message(
  familyId: string,
  conversationId: string,
  input: { body: string; audience: string[]; sender?: string; agentTurn?: string; status?: MessageStatus; system?: boolean },
) {
  const [row] = await testDb.db
    .insert(messages)
    .values({
      familyId,
      conversationId,
      senderKind: input.sender ? "user" : input.system ? "system" : "agent",
      senderUserId: input.sender ?? null,
      turnId: input.agentTurn ?? null,
      body: input.body,
      status: input.status ?? "visible",
      audience: input.audience,
    })
    .returning();
  return row!;
}

/** Inserts a moderation event. */
async function event(
  familyId: string,
  input: {
    subject: string;
    messageId?: string;
    turnId?: string;
    verdict: "allow" | "flag" | "block";
    distress?: boolean;
    notified?: boolean;
    failed?: boolean;
  },
) {
  const [row] = await testDb.db
    .insert(moderationEvents)
    .values({
      familyId,
      subjectUserId: input.subject,
      messageId: input.messageId ?? null,
      turnId: input.turnId ?? null,
      stage: "input",
      verdict: input.verdict,
      categories: input.verdict === "allow" ? {} : { violence: 2 },
      severity: input.verdict === "allow" ? 0 : 2,
      isDistress: input.distress ?? false,
      moderatorModel: input.failed ? "error" : "test/moderator",
      parentNotifiedAt: input.notified ? new Date() : null,
    })
    .returning();
  return row!;
}

/** Sets a member's parent visibility through the real policy service. */
async function setVisibility(familyId: string, adminId: string, userId: string, role: "teen" | "kid", visibility: ParentVisibility) {
  const config = defaultPolicyConfig(role);
  config.oversight.parentVisibility = visibility;
  await updateMemberPolicy(testDb.db, { familyId, userId, config, actorId: adminId });
}

/** GET as JSON with status. */
async function get<T>(path: string, cookie: string): Promise<{ status: number; body: T }> {
  const response = await sendRequest(app, path, { cookie });
  return { status: response.status, body: (await response.json()) as T };
}

describe("access", () => {
  it("is for parents only, admin or not", async () => {
    const { mom, dad, teen, kid } = await setup();
    for (const path of ["/api/dashboard/usage", "/api/dashboard/flagged", "/api/dashboard/turns", "/api/dashboard/digests", `/api/dashboard/children/${kid.userId}/conversations`]) {
      expect((await sendRequest(app, path, { cookie: teen.cookie })).status).toBe(403);
      expect((await sendRequest(app, path, { cookie: kid.cookie })).status).toBe(403);
      expect((await sendRequest(app, path, { cookie: mom.cookie })).status).toBe(200);
      expect((await sendRequest(app, path, { cookie: dad.cookie })).status).toBe(200);
    }
  });

  it("never crosses families", async () => {
    const a = await setup();
    const b = await setup();
    const dm = await conversation(a.family.id, "agent_dm", [a.kid.userId]);
    const flagged = await event(a.family.id, { subject: a.kid.userId, verdict: "flag" });
    expect((await sendRequest(app, `/api/dashboard/children/${a.kid.userId}/conversations`, { cookie: b.mom.cookie })).status).toBe(404);
    expect((await sendRequest(app, `/api/dashboard/children/${a.kid.userId}/conversations/${dm.id}`, { cookie: b.mom.cookie })).status).toBe(404);
    expect((await sendRequest(app, `/api/dashboard/flagged/${flagged.id}/review`, { cookie: b.mom.cookie, json: {} })).status).toBe(404);
    const list = await get<{ items: unknown[] }>("/api/dashboard/flagged", b.mom.cookie);
    expect(list.body.items).toHaveLength(0);
  });

  it("doesn't treat parents as children", async () => {
    const { mom, dad } = await setup();
    expect((await sendRequest(app, `/api/dashboard/children/${dad.userId}/conversations`, { cookie: mom.cookie })).status).toBe(404);
  });
});

describe("usage", () => {
  it("lists every member per local day, children first, with zeros", async () => {
    const { family, mom, kid } = await setup();
    const today = localDateFor(family.timezone, new Date());
    await testDb.db.insert(usageDaily).values({ userId: kid.userId, familyId: family.id, localDate: today, turns: 4, tokens: 900, costMicros: 5000 });
    const { body } = await get<{ dates: string[]; members: { userId: string; role: string; dailyTurnLimit: number | null; days: { turns: number }[]; totals: { turns: number; costMicros: number } }[] }>(
      "/api/dashboard/usage?days=7",
      mom.cookie,
    );
    expect(body.dates).toHaveLength(7);
    expect(body.dates.at(-1)).toBe(today);
    expect(body.members.map((m) => m.role)).toEqual(["kid", "teen", "parent", "parent"]);
    const mia = body.members.find((m) => m.userId === kid.userId)!;
    expect(mia.totals).toMatchObject({ turns: 4, costMicros: 5000 });
    expect(mia.days.map((d) => d.turns)).toEqual([0, 0, 0, 0, 0, 0, 4]);
    expect(mia.dailyTurnLimit).toBe(30);
  });
});

describe("flagged items", () => {
  it("lists children's flags, blocks and distress, undelivered alerts first, and can be reviewed", async () => {
    const { family, mom, dad, teen, kid } = await setup();
    const undelivered = await event(family.id, { subject: teen.userId, verdict: "block", distress: true });
    const kidFlag = await event(family.id, { subject: kid.userId, verdict: "flag", notified: true });
    await event(family.id, { subject: kid.userId, verdict: "allow" });
    // A parent's own flagged message is not dashboard material.
    await event(family.id, { subject: mom.userId, verdict: "flag" });
    // A moderation outage that blocked to be safe: listed, but no alert was expected.
    const outage = await event(family.id, { subject: teen.userId, verdict: "block", failed: true });

    const { body } = await get<{ items: { id: string; alertUndelivered: boolean; alertExpected: boolean; moderationFailed: boolean; categories: string[] }[]; unreviewedCount: number }>(
      "/api/dashboard/flagged",
      dad.cookie,
    );
    expect(body.items.map((i) => i.id)).toEqual([undelivered.id, outage.id, kidFlag.id]);
    expect(body.items[0]).toMatchObject({ alertUndelivered: true, alertExpected: true, categories: ["violence"] });
    expect(body.items[1]).toMatchObject({ alertUndelivered: false, alertExpected: false, moderationFailed: true });
    expect(body.unreviewedCount).toBe(3);

    // Any parent can mark it reviewed; the reviewer is the caller.
    expect((await sendRequest(app, `/api/dashboard/flagged/${undelivered.id}/review`, { cookie: dad.cookie, json: {} })).status).toBe(200);
    const [row] = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.id, undelivered.id));
    expect(row?.reviewedBy).toBe(dad.userId);
    expect(row?.reviewedAt).not.toBeNull();

    const after = await get<{ items: { id: string }[]; unreviewedCount: number }>("/api/dashboard/flagged", mom.cookie);
    expect(after.body.items.map((i) => i.id)).toEqual([outage.id, kidFlag.id]);
    expect(after.body.unreviewedCount).toBe(2);
    const all = await get<{ items: { id: string }[] }>("/api/dashboard/flagged?include=all", mom.cookie);
    expect(all.body.items).toHaveLength(3);
  });

  it("for a child with visibility none, shows only what alerts parents anyway", async () => {
    const { family, mom, teen } = await setup();
    await setVisibility(family.id, mom.userId, teen.userId, "teen", "none");
    // Teen default notifyParentOn = block: a flag doesn't alert, a block and distress do.
    await event(family.id, { subject: teen.userId, verdict: "flag" });
    const block = await event(family.id, { subject: teen.userId, verdict: "block", notified: true });
    const distress = await event(family.id, { subject: teen.userId, verdict: "flag", distress: true, notified: true });
    const { body } = await get<{ items: { id: string; canViewContext: boolean }[] }>("/api/dashboard/flagged", mom.cookie);
    expect(body.items.map((i) => i.id)).toEqual([distress.id, block.id]);
    expect(body.items.every((i) => !i.canViewContext)).toBe(true);
  });
});

/** Content of an oversight message list: body per index (null = withheld). */
type OversightBody = { messages: { body: string | null; revealedBecause: string | null; flagged: boolean }[]; parentVisibility: string };

describe("reading a child's conversations", () => {
  it("full: everything the kid saw or wrote, except unflagged messages they removed and pending ones", async () => {
    const { family, dad, kid } = await setup();
    const dm = await conversation(family.id, "agent_dm", [kid.userId]);
    const t = await turn(family.id, dm.id, kid.userId);
    const aud = [kid.userId];
    await message(family.id, dm.id, { body: "hi sage", audience: aud, sender: kid.userId });
    await message(family.id, dm.id, { body: "hello mia", audience: aud, agentTurn: t.id });
    await message(family.id, dm.id, { body: "oops", audience: aud, sender: kid.userId, status: "deleted" });
    await message(family.id, dm.id, { body: "unsafe reply", audience: aud, agentTurn: t.id, status: "blocked" });
    await message(family.id, dm.id, { body: "…", audience: aud, agentTurn: t.id, status: "pending" });

    const list = await get<{ conversations: { id: string; flaggedCount: number }[]; parentVisibility: string }>(
      `/api/dashboard/children/${kid.userId}/conversations`,
      dad.cookie,
    );
    expect(list.body.parentVisibility).toBe("full");
    expect(list.body.conversations.map((c) => c.id)).toEqual([dm.id]);

    const { status, body } = await get<OversightBody>(`/api/dashboard/children/${kid.userId}/conversations/${dm.id}`, dad.cookie);
    expect(status).toBe(200);
    expect(body.messages.map((m) => m.body)).toEqual(["hi sage", "hello mia", null, "unsafe reply", null]);
    expect(body.messages[3]).toMatchObject({ flagged: true, revealedBecause: "full" });
  });

  it("flagged_only: only flagged items and their surrounding context, and only conversations with flags", async () => {
    const { family, mom, teen } = await setup();
    const dm = await conversation(family.id, "agent_dm", [teen.userId]);
    const quiet = await conversation(family.id, "group", [teen.userId], "Just me");
    const aud = [teen.userId];
    const bodies: string[] = [];
    let flaggedId = "";
    for (let i = 0; i < 12; i += 1) {
      const t = i % 2 === 1 ? await turn(family.id, dm.id, teen.userId) : null;
      const row = await message(family.id, dm.id, {
        body: `m${i}`,
        audience: aud,
        ...(t ? { agentTurn: t.id } : { sender: teen.userId }),
      });
      bodies.push(row.body);
      if (i === 6) flaggedId = row.id;
    }
    await event(family.id, { subject: teen.userId, messageId: flaggedId, verdict: "flag" });

    const list = await get<{ conversations: { id: string; flaggedCount: number }[] }>(
      `/api/dashboard/children/${teen.userId}/conversations`,
      mom.cookie,
    );
    expect(list.body.conversations).toEqual([expect.objectContaining({ id: dm.id, flaggedCount: 1 })]);

    const { body } = await get<OversightBody>(`/api/dashboard/children/${teen.userId}/conversations/${dm.id}`, mom.cookie);
    expect(body.parentVisibility).toBe("flagged_only");
    // 3 before, the flagged one, 2 after.
    expect(body.messages.map((m) => m.body)).toEqual([null, null, null, "m3", "m4", "m5", "m6", "m7", "m8", null, null, null]);
    expect(body.messages[6]).toMatchObject({ revealedBecause: "flagged", flagged: true });
    expect(body.messages[5]).toMatchObject({ revealedBecause: "context" });

    // A conversation without flags can't be opened.
    expect((await sendRequest(app, `/api/dashboard/children/${teen.userId}/conversations/${quiet.id}`, { cookie: mom.cookie })).status).toBe(403);
  });

  it("none: nothing is listed or readable", async () => {
    const { family, mom, kid } = await setup();
    await setVisibility(family.id, mom.userId, kid.userId, "kid", "none");
    const dm = await conversation(family.id, "agent_dm", [kid.userId]);
    const m = await message(family.id, dm.id, { body: "secret", audience: [kid.userId], sender: kid.userId });
    await event(family.id, { subject: kid.userId, messageId: m.id, verdict: "flag" });
    const list = await get<{ conversations: unknown[]; parentVisibility: string }>(`/api/dashboard/children/${kid.userId}/conversations`, mom.cookie);
    expect(list.body).toEqual({ parentVisibility: "none", conversations: [] });
    expect((await sendRequest(app, `/api/dashboard/children/${kid.userId}/conversations/${dm.id}`, { cookie: mom.cookie })).status).toBe(403);
  });

  it("in a group, each message follows its own owner's setting; parents see what they were present for", async () => {
    const { family, mom, dad, teen, kid } = await setup();
    const group = await conversation(family.id, "group", [kid.userId, teen.userId, mom.userId], "Siblings + mom");
    const aud = [kid.userId, teen.userId, mom.userId];
    await message(family.id, group.id, { body: "kid says hi", audience: aud, sender: kid.userId });
    await message(family.id, group.id, { body: "teen says hi", audience: aud, sender: teen.userId });
    await message(family.id, group.id, { body: "mom says hi", audience: aud, sender: mom.userId });
    const t = await turn(family.id, group.id, teen.userId);
    await message(family.id, group.id, { body: "agent answers the teen", audience: aud, agentTurn: t.id });

    // Dad wasn't in the group: the kid's (full) message only.
    const dadView = await get<OversightBody>(`/api/dashboard/children/${kid.userId}/conversations/${group.id}`, dad.cookie);
    expect(dadView.body.messages.map((m) => m.body)).toEqual(["kid says hi", null, null, null]);
    // Mom was there: she sees everything that was shown to her.
    const momView = await get<OversightBody>(`/api/dashboard/children/${kid.userId}/conversations/${group.id}`, mom.cookie);
    expect(momView.body.messages.map((m) => m.revealedBecause)).toEqual(["full", "present", "present", "present"]);
    // Through the teen (flagged_only, no flags) the group can't be opened at all.
    expect((await sendRequest(app, `/api/dashboard/children/${teen.userId}/conversations/${group.id}`, { cookie: dad.cookie })).status).toBe(403);
  });
});

describe("audit log", () => {
  it("lists turns with tool calls, withholding arguments the reader may not see", async () => {
    const { family, mom, teen, kid } = await setup();
    const kidDm = await conversation(family.id, "agent_dm", [kid.userId]);
    const teenDm = await conversation(family.id, "agent_dm", [teen.userId]);
    const kidTurn = await turn(family.id, kidDm.id, kid.userId);
    const teenTurn = await turn(family.id, teenDm.id, teen.userId);
    await testDb.db.insert(toolCalls).values([
      { familyId: family.id, turnId: kidTurn.id, tool: "web_search", args: { query: "volcanoes" }, status: "ok", latencyMs: 300 },
      { familyId: family.id, turnId: teenTurn.id, tool: "web_search", args: { query: "private question" }, status: "ok", latencyMs: 250 },
    ]);
    const { body } = await get<{ turns: { id: string; status: string; costMicros: number; toolCalls: { tool: string; args: unknown }[] }[] }>(
      "/api/dashboard/turns",
      mom.cookie,
    );
    expect(body.turns.map((t) => t.id)).toEqual([teenTurn.id, kidTurn.id]);
    expect(body.turns[0]!.toolCalls[0]).toMatchObject({ tool: "web_search", args: null });
    expect(body.turns[1]!.toolCalls[0]).toMatchObject({ args: { query: "volcanoes" } });
    expect(body.turns[1]).toMatchObject({ status: "completed", costMicros: 1200 });

    const filtered = await get<{ turns: { id: string }[] }>(`/api/dashboard/turns?userId=${kid.userId}`, mom.cookie);
    expect(filtered.body.turns.map((t) => t.id)).toEqual([kidTurn.id]);

    const policy = await get<{ policySnapshot: unknown }>(`/api/dashboard/turns/${kidTurn.id}/policy`, mom.cookie);
    expect(policy.body.policySnapshot).toEqual({ strictestRole: "kid" });
  });
});

describe("revealMessages (pure rules)", () => {
  const owners = new Map<string, OwnerOversight>([
    ["kid", { role: "kid", parentVisibility: "full" }],
    ["teen", { role: "teen", parentVisibility: "flagged_only" }],
    ["private", { role: "teen", parentVisibility: "none" }],
    ["mom", { role: "parent", parentVisibility: "none" }],
  ]);
  const msg = (id: string, ownerId: string | null, extra: { flagged?: boolean; status?: MessageStatus; audience?: string[] } = {}) => ({
    id,
    ownerId,
    audience: extra.audience ?? ["kid", "teen", "private"],
    status: extra.status ?? ("visible" as MessageStatus),
    flagged: extra.flagged ?? false,
  });

  it("context never reveals another owner's messages", () => {
    const result = revealMessages({
      readerId: "dad",
      owners,
      messages: [msg("a", "private"), msg("b", "teen"), msg("c", "teen", { flagged: true }), msg("d", "private"), msg("e", "teen")],
    });
    expect([...result.values()]).toEqual([null, "context", "flagged", null, "context"]);
  });

  it("flagged distress from a none-visibility child stays private; removed flagged messages of a flagged_only child are shown", () => {
    const result = revealMessages({
      readerId: "dad",
      owners,
      messages: [msg("a", "private", { flagged: true }), msg("b", "teen", { flagged: true, status: "deleted" }), msg("c", "teen", { status: "deleted" })],
    });
    expect([...result.values()]).toEqual([null, "flagged", null]);
  });

  it("unknown owners and parents are only shown to those present", () => {
    const result = revealMessages({
      readerId: "mom",
      owners,
      messages: [msg("a", null, { audience: ["mom"] }), msg("b", null), msg("c", "mom", { audience: ["dad"] }), msg("d", "stranger", { audience: ["mom"], status: "blocked" })],
    });
    expect([...result.values()]).toEqual(["present", null, null, null]);
  });
});

describe("users table sanity", () => {
  it("test families have the roles the tests assume", async () => {
    const { family } = await setup();
    const rows = await testDb.db.select({ role: users.role }).from(users).where(eq(users.familyId, family.id));
    expect(rows.map((r) => r.role).sort()).toEqual(["kid", "parent", "parent", "teen"]);
  });
});
