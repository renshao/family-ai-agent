/**
 * Weekly digests (src/digests/weekly.ts): which week is due in the family's
 * time zone, the counts (and that no message text ever gets in), who gets
 * one, idempotency, push delivery, and the dashboard listing.
 */
import { defaultPolicyConfig } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import {
  agentTurns,
  conversationMembers,
  conversations,
  messages,
  moderationEvents,
  pushSubscriptions,
  usageDaily,
  weeklyDigests,
} from "../src/db/schema/index.ts";
import { buildWeeklyDigests, deliverWeeklyDigests, digestPushBody, digestWeek, runWeeklyDigests } from "../src/digests/weekly.ts";
import { updateMemberPolicy } from "../src/policy/service.ts";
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

beforeAll(async () => {
  testDb = await createTestDatabase();
  const config = testConfig(testDb.url);
  app = createApp({ db: testDb.db, auth: createAuth(testDb.db, config, recordingMailer()), config, pushSend: null });
});
afterAll(async () => {
  await testDb?.drop();
});

/** Monday 2026-12-14 09:00 in Los Angeles (PST, UTC-8): last week's digest is due. */
const MONDAY_MORNING = new Date("2026-12-14T17:00:00Z");

/** A message text that must never appear in a digest. */
const SECRET = "my secret diary entry about the treehouse";

let familyCounter = 0;

/** A family with an admin parent, a teen, a kid and a second kid whose summary is off. */
async function setup() {
  familyCounter += 1;
  const family = await createFamily(testDb.db, `Family ${familyCounter}`);
  const mom = await joinFamily(app, testDb.db, family.id, { role: "parent", handle: "mom", admin: true, email: `mom${familyCounter}@example.com` });
  const teen = await joinFamily(app, testDb.db, family.id, { role: "teen", handle: "leo", displayName: "Leo" });
  const kid = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "mia", displayName: "Mia" });
  const quiet = await joinFamily(app, testDb.db, family.id, { role: "kid", handle: "ivy", displayName: "Ivy" });
  const config = defaultPolicyConfig("kid");
  config.oversight.weeklySummary = false;
  await updateMemberPolicy(testDb.db, { familyId: family.id, userId: quiet.userId, config, actorId: mom.userId });
  return { family, mom, teen, kid, quiet };
}

describe("digestWeek", () => {
  const tz = "America/Los_Angeles";
  it("is last Monday–Sunday once it's Monday 08:00 local", () => {
    expect(digestWeek(tz, MONDAY_MORNING)).toEqual({ weekStart: "2026-12-07", weekEnd: "2026-12-13" });
    expect(digestWeek(tz, new Date("2026-12-16T20:00:00Z"))).toEqual({ weekStart: "2026-12-07", weekEnd: "2026-12-13" });
  });
  it("before Monday 08:00, it is still the week before", () => {
    // Monday 07:00 local.
    expect(digestWeek(tz, new Date("2026-12-14T15:00:00Z"))).toEqual({ weekStart: "2026-11-30", weekEnd: "2026-12-06" });
    // Sunday 23:00 local (already Monday in UTC).
    expect(digestWeek(tz, new Date("2026-12-14T07:00:00Z"))).toEqual({ weekStart: "2026-11-30", weekEnd: "2026-12-06" });
  });
});

describe("building digests", () => {
  it("counts the week for each child with summaries on, without any message text", async () => {
    const { family, mom, teen, kid, quiet } = await setup();
    const f = family.id;
    await testDb.db.insert(usageDaily).values([
      { userId: kid.userId, familyId: f, localDate: "2026-12-08", turns: 5, tokens: 1000, costMicros: 2000 },
      { userId: kid.userId, familyId: f, localDate: "2026-12-13", turns: 3, tokens: 500, costMicros: 1000 },
      // Outside the week: ignored.
      { userId: kid.userId, familyId: f, localDate: "2026-12-14", turns: 9, tokens: 9, costMicros: 9 },
      { userId: kid.userId, familyId: f, localDate: "2026-12-06", turns: 9, tokens: 9, costMicros: 9 },
    ]);
    const [dm] = await testDb.db
      .insert(conversations)
      .values({ familyId: f, kind: "agent_dm", agentMode: "always", createdBy: kid.userId })
      .returning();
    await testDb.db.insert(conversationMembers).values({ conversationId: dm!.id, userId: kid.userId, familyId: f });
    const [secret] = await testDb.db
      .insert(messages)
      .values({ familyId: f, conversationId: dm!.id, senderKind: "user", senderUserId: kid.userId, body: SECRET, audience: [kid.userId] })
      .returning();
    const inWeek = new Date("2026-12-10T20:00:00Z");
    const event = (verdict: "flag" | "block", isDistress = false, createdAt = inWeek) => ({
      familyId: f,
      subjectUserId: kid.userId,
      messageId: secret!.id,
      stage: "input" as const,
      verdict,
      isDistress,
      moderatorModel: "test",
      categories: { violence: 2 },
      createdAt,
    });
    await testDb.db.insert(moderationEvents).values([
      event("flag"),
      event("block", true),
      // Monday 02:00 local: next week.
      event("flag", false, new Date("2026-12-14T10:00:00Z")),
    ]);
    await testDb.db.insert(agentTurns).values([
      { familyId: f, conversationId: dm!.id, triggeredByUserId: kid.userId, policySnapshot: {}, status: "blocked_time", startedAt: inWeek },
      { familyId: f, conversationId: dm!.id, triggeredByUserId: kid.userId, policySnapshot: {}, status: "blocked_limit", startedAt: inWeek },
      { familyId: f, conversationId: dm!.id, triggeredByUserId: kid.userId, policySnapshot: {}, status: "completed", startedAt: inWeek },
    ]);

    const created = await buildWeeklyDigests(testDb.db, { familyId: f, now: MONDAY_MORNING });
    // The teen and the kid; not the parent, not the kid whose summary is off.
    expect(created.map((d) => d.userId).sort()).toEqual([teen.userId, kid.userId].sort());
    expect(created.some((d) => d.userId === quiet.userId || d.userId === mom.userId)).toBe(false);

    const mia = created.find((d) => d.userId === kid.userId)!;
    expect(mia).toMatchObject({ weekStart: "2026-12-07", weekEnd: "2026-12-13" });
    expect(mia.stats).toEqual({
      turns: 8,
      tokens: 1500,
      costMicros: 3000,
      activeDays: 2,
      flagged: 1,
      blocked: 1,
      distress: 1,
      quietHoursRefusals: 1,
      limitRefusals: 1,
    });
    // Counts only: nothing anyone wrote.
    const stored = await testDb.db.select().from(weeklyDigests).where(eq(weeklyDigests.familyId, f));
    expect(JSON.stringify(stored)).not.toContain("treehouse");
    expect(JSON.stringify(stored)).not.toContain("violence");

    // Idempotent: the hourly job can run again safely.
    expect(await buildWeeklyDigests(testDb.db, { familyId: f, now: MONDAY_MORNING })).toHaveLength(0);
  });
});

describe("delivering digests", () => {
  it("pushes one summary to the parents and records the delivery", async () => {
    const { family, mom } = await setup();
    await testDb.db.insert(pushSubscriptions).values({
      familyId: family.id,
      userId: mom.userId,
      endpoint: `https://push.example/${mom.userId}`,
      p256dh: "k",
      auth: "a",
    });
    const pushed: string[] = [];
    const send: PushSend = async (_target, payload) => {
      pushed.push(payload);
    };

    await runWeeklyDigests(testDb.db, send, MONDAY_MORNING);
    const ours = pushed.map((p) => JSON.parse(p) as { title: string; body: string; url: string }).filter((p) => p.body.includes("Leo"));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({ title: "Weekly summary", url: "/parents/summaries" });
    expect(ours[0]!.body).toMatch(/Leo: 0 turns/);
    const rows = await testDb.db.select().from(weeklyDigests).where(eq(weeklyDigests.familyId, family.id));
    expect(rows.every((row) => row.deliveredAt !== null)).toBe(true);

    // Already delivered: nothing more is sent.
    expect(await deliverWeeklyDigests(testDb.db, send, { familyId: family.id, now: MONDAY_MORNING })).toBe(0);

    // Parents see them in the dashboard; children don't.
    const list = await sendRequest(app, "/api/dashboard/digests", { cookie: mom.cookie });
    expect(((await list.json()) as { digests: unknown[] }).digests).toHaveLength(2);
  });

  it("summarizes counts per child in one line", () => {
    const zero = { turns: 0, tokens: 0, costMicros: 0, activeDays: 0, flagged: 0, blocked: 0, distress: 0, quietHoursRefusals: 0, limitRefusals: 0 };
    expect(
      digestPushBody([
        { displayName: "Mia", stats: { ...zero, turns: 42, flagged: 1, blocked: 1 } },
        { displayName: "Leo", stats: { ...zero, turns: 1, distress: 1 } },
      ]),
    ).toBe("Mia: 42 turns, 2 flagged · Leo: 1 turn, 1 distress");
  });
});
