/**
 * Time gate (src/policy/time-gate.ts) and local time (src/policy/local-time.ts):
 * quiet hours keyed by evening, across midnight, weekends and daylight-saving
 * changes in America/Los_Angeles; grants; daily limit; cost cap; atomic usage.
 *
 * Dates used (America/Los_Angeles, 2026):
 * - Mon 2026-03-02 is a school night; Fri 2026-03-06 / Sat 2026-03-07 are weekend evenings.
 * - DST starts Sun 2026-03-08 02:00 PST → 03:00 PDT (UTC-8 → UTC-7).
 * - DST ends Sun 2026-11-01 02:00 PDT → 01:00 PST.
 */
import { randomUUID } from "node:crypto";
import { defaultPolicyConfig, type AccessConfig, type Role } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { usageDaily, users } from "../src/db/schema/index.ts";
import { createGrant } from "../src/policy/grants.ts";
import { addDays, formatClock, instantFor, localDateFor, localDateTimeFor } from "../src/policy/local-time.ts";
import { assignDefaultPolicy } from "../src/policy/service.ts";
import {
  checkTimeGate,
  createShouldNotify,
  isInQuietHours,
  quietHoursStatus,
  recordUsage,
} from "../src/policy/time-gate.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

const LA = "America/Los_Angeles";

/** Mon 2026-03-02 12:00 PST, outside quiet hours. */
const NOON_ISO = "2026-03-02T20:00:00Z";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** Kid default access (school nights 20:30–07:00, weekends 21:30–08:00). */
const kidAccess = (): AccessConfig => defaultPolicyConfig("kid").access;

/** Pure quiet-hours check for the kid default. */
function quiet(iso: string, extraMinutes = 0) {
  return quietHoursStatus({ timezone: LA, quietHours: kidAccess().quietHours, now: new Date(iso), extraMinutes });
}

/** Inserts a family member with their role's default policy. */
async function member(familyId: string, role: Role) {
  const handle = `${role}${randomUUID().slice(0, 8)}`;
  const [row] = await testDb.db
    .insert(users)
    .values({ familyId, handle, displayName: handle, email: `${randomUUID()}@example.com`, role })
    .returning();
  if (!row) throw new Error("no user");
  await assignDefaultPolicy(testDb.db, { familyId, userId: row.id, role });
  return row;
}

describe("local time", () => {
  it("computes the local date and time across midnight UTC", () => {
    // 2026-03-03T05:00Z = Mon 2026-03-02 21:00 PST.
    expect(localDateTimeFor(LA, new Date("2026-03-03T05:00:00Z"))).toEqual({
      date: "2026-03-02",
      weekday: 1,
      minutes: 21 * 60,
    });
    expect(localDateFor(LA, new Date("2026-03-03T08:30:00Z"))).toBe("2026-03-03");
  });

  it("converts wall-clock times to instants on both sides of DST changes", () => {
    expect(instantFor(LA, "2026-03-07", 8 * 60).toISOString()).toBe("2026-03-07T16:00:00.000Z");
    expect(instantFor(LA, "2026-03-08", 8 * 60).toISOString()).toBe("2026-03-08T15:00:00.000Z");
    // 02:30 doesn't exist on 2026-03-08: first instant after the gap.
    expect(instantFor(LA, "2026-03-08", 2 * 60 + 30).toISOString()).toBe("2026-03-08T10:30:00.000Z");
    // 01:30 happens twice on 2026-11-01: the first (PDT) occurrence.
    expect(instantFor(LA, "2026-11-01", 90).toISOString()).toBe("2026-11-01T08:30:00.000Z");
    expect(instantFor(LA, "2026-11-01", 8 * 60).toISOString()).toBe("2026-11-01T16:00:00.000Z");
    // Minutes past a day roll into the next date.
    expect(instantFor(LA, "2026-03-07", 24 * 60 + 8 * 60).toISOString()).toBe("2026-03-08T15:00:00.000Z");
  });

  it("adds days and formats clocks", () => {
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(formatClock(420)).toBe("7:00 am");
    expect(formatClock(0)).toBe("12:00 am");
    expect(formatClock(12 * 60)).toBe("12:00 pm");
    expect(formatClock(20 * 60 + 30)).toBe("8:30 pm");
    expect(formatClock(24 * 60 + 390)).toBe("6:30 am");
  });
});

describe("quietHoursStatus", () => {
  it("applies a school-night window across midnight", () => {
    // Mon 2026-03-02 (PST, UTC-8).
    expect(quiet("2026-03-03T04:29:00Z").quiet).toBe(false); // 20:29
    expect(quiet("2026-03-03T04:30:00Z").quiet).toBe(true); // 20:30
    const morning = quiet("2026-03-03T14:59:00Z"); // Tue 06:59, Monday's window
    expect(morning).toMatchObject({ quiet: true, endsAtMinutes: 24 * 60 + 7 * 60 });
    if (morning.quiet) expect(morning.endsAt.toISOString()).toBe("2026-03-03T15:00:00.000Z");
    expect(quiet("2026-03-03T15:00:00Z").quiet).toBe(false); // Tue 07:00
  });

  it("keys windows by the evening they start (Friday night is a weekend window)", () => {
    // Fri 2026-03-06 21:00 PST: the Friday window starts at 21:30, not 20:30.
    expect(quiet("2026-03-07T05:00:00Z").quiet).toBe(false);
    expect(quiet("2026-03-07T05:30:00Z").quiet).toBe(true);
    // Sat 07:30: still Friday's window (ends 08:00), not Saturday's.
    expect(quiet("2026-03-07T15:30:00Z").quiet).toBe(true);
    // Sun 2026-03-01 07:30 PST: Saturday's window still running (ends 08:00).
    expect(quiet("2026-03-01T15:30:00Z").quiet).toBe(true);
    // Mon 2026-03-02 07:30 PST: Sunday is a school night, its window ended at 07:00.
    expect(quiet("2026-03-02T15:30:00Z").quiet).toBe(false);
    // Thu 2026-03-05 20:45 PST: a school night.
    expect(quiet("2026-03-06T04:45:00Z").quiet).toBe(true);
  });

  it("ends at the right moment on the night clocks spring forward", () => {
    // Sat 2026-03-07 window 21:30 → Sun 08:00 PDT (= 15:00Z, not 16:00Z).
    const before = quiet("2026-03-08T14:59:00Z"); // 07:59 PDT
    expect(before.quiet).toBe(true);
    if (before.quiet) expect(before.endsAt.toISOString()).toBe("2026-03-08T15:00:00.000Z");
    expect(quiet("2026-03-08T15:00:00Z").quiet).toBe(false); // 08:00 PDT
  });

  it("ends at the right moment on the night clocks fall back", () => {
    // Sat 2026-10-31 window 21:30 PDT → Sun 08:00 PST (= 16:00Z).
    expect(quiet("2026-11-01T04:30:00Z").quiet).toBe(true); // Sat 21:30 PDT
    const before = quiet("2026-11-01T15:59:00Z"); // 07:59 PST
    expect(before.quiet).toBe(true);
    if (before.quiet) expect(before.endsAt.toISOString()).toBe("2026-11-01T16:00:00.000Z");
    expect(quiet("2026-11-01T16:00:00Z").quiet).toBe(false); // 08:00 PST
    // Both 01:30s are inside the window.
    expect(quiet("2026-11-01T08:30:00Z").quiet).toBe(true);
    expect(quiet("2026-11-01T09:30:00Z").quiet).toBe(true);
  });

  it("delays the start by extra minutes but never moves the end", () => {
    // Mon 20:45 PST with 30 extra minutes: window now starts 21:00.
    expect(quiet("2026-03-03T04:45:00Z", 30).quiet).toBe(false);
    expect(quiet("2026-03-03T05:00:00Z", 30).quiet).toBe(true);
    expect(quiet("2026-03-03T14:59:00Z", 30).quiet).toBe(true); // Tue 06:59
    // A delay past the end cancels that night's quiet hours.
    expect(quiet("2026-03-03T14:00:00Z", 11 * 60).quiet).toBe(false);
  });

  it("handles same-day windows and missing or empty windows", () => {
    const quietHours = { ...kidAccess().quietHours, mon: { start: "13:00", end: "15:00" }, tue: { start: "10:00", end: "10:00" } };
    const check = (iso: string) => quietHoursStatus({ timezone: LA, quietHours, now: new Date(iso), extraMinutes: 0 });
    expect(check("2026-03-02T21:30:00Z").quiet).toBe(true); // Mon 13:30
    expect(check("2026-03-02T23:00:00Z").quiet).toBe(false); // Mon 15:00
    expect(check("2026-03-03T18:00:00Z").quiet).toBe(false); // Tue 10:00, empty window
    const none = defaultPolicyConfig("parent").access.quietHours;
    expect(quietHoursStatus({ timezone: LA, quietHours: none, now: new Date("2026-03-03T10:00:00Z"), extraMinutes: 0 }).quiet).toBe(false);
  });
});

describe("checkTimeGate", () => {
  /** Runs the gate for a member with the kid default access, optionally modified. */
  async function gate(userId: string, familyId: string, iso: string, edit?: (access: AccessConfig) => void) {
    const access = kidAccess();
    edit?.(access);
    return checkTimeGate(testDb.db, { userId, familyId, timezone: LA, access, now: new Date(iso) });
  }

  const NOON = NOON_ISO;

  it("allows a turn and reports the local date", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    expect(await gate(kid.id, family.id, NOON)).toEqual({ allowed: true, localDate: "2026-03-02" });
  });

  it("refuses during quiet hours with a friendly message", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const result = await gate(kid.id, family.id, "2026-03-03T06:00:00Z"); // Mon 22:00
    expect(result).toMatchObject({
      allowed: false,
      reason: "quiet_hours",
      message: "It's quiet time until 7:00 am — see you in the morning!",
      localDate: "2026-03-02",
    });
    if (!result.allowed) expect(result.until?.toISOString()).toBe("2026-03-03T15:00:00.000Z");
  });

  it("applies active extra_time grants and ignores expired ones", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const at = "2026-03-03T04:45:00Z"; // Mon 20:45, quiet by default
    const now = new Date("2026-03-03T04:00:00Z");
    expect((await gate(kid.id, family.id, at)).allowed).toBe(false);

    await createGrant(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      kind: "extra_time",
      amount: 60,
      expiresAt: new Date("2026-03-03T04:40:00Z"), // expired by 20:45
      now,
    });
    expect((await gate(kid.id, family.id, at)).allowed).toBe(false);

    await createGrant(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      kind: "extra_time",
      amount: 30,
      expiresAt: new Date("2026-03-03T08:00:00Z"),
      now,
    });
    expect((await gate(kid.id, family.id, at)).allowed).toBe(true);
    expect((await gate(kid.id, family.id, "2026-03-03T05:00:00Z")).allowed).toBe(false); // 21:00
  });

  it("enforces the daily turn limit, raised by extra_turns grants", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const limit = (access: AccessConfig) => {
      access.dailyTurnLimit = 3;
    };
    await recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 3, tokens: 0, costMicros: 0 });

    const blocked = await gate(kid.id, family.id, NOON, limit);
    expect(blocked).toMatchObject({ allowed: false, reason: "daily_limit" });
    if (!blocked.allowed) expect(blocked.until?.toISOString()).toBe("2026-03-03T08:00:00.000Z"); // next local midnight

    // Usage on another day doesn't count.
    expect((await gate(kid.id, family.id, "2026-03-03T20:00:00Z", limit)).allowed).toBe(true);

    await createGrant(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      kind: "extra_turns",
      amount: 2,
      expiresAt: new Date("2026-03-03T08:00:00Z"),
      now: new Date(NOON),
    });
    expect((await gate(kid.id, family.id, NOON, limit)).allowed).toBe(true);
    await recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 2, tokens: 0, costMicros: 0 });
    expect(await gate(kid.id, family.id, NOON, limit)).toMatchObject({ allowed: false, reason: "daily_limit" });

    // Unlimited means unlimited.
    expect((await gate(kid.id, family.id, NOON, (a) => (a.dailyTurnLimit = null))).allowed).toBe(true);
  });

  it("enforces the hidden cost cap, which grants don't raise", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    await recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 1, tokens: 100, costMicros: 999_999 });
    expect((await gate(kid.id, family.id, NOON)).allowed).toBe(true); // cap $1

    await recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 0, tokens: 0, costMicros: 1 });
    await createGrant(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      kind: "extra_turns",
      amount: 10,
      expiresAt: new Date("2026-03-03T08:00:00Z"),
      now: new Date(NOON),
    });
    const blocked = await gate(kid.id, family.id, NOON);
    expect(blocked).toMatchObject({ allowed: false, reason: "cost_cap" });
    if (!blocked.allowed) expect(blocked.message).not.toMatch(/\$|cost|money/i);

    expect((await gate(kid.id, family.id, NOON, (a) => (a.dailyCostCapUsd = null))).allowed).toBe(true);
  });

  it("checks quiet hours before limits", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    await recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 100, tokens: 0, costMicros: 0 });
    expect(await gate(kid.id, family.id, "2026-03-03T06:00:00Z")).toMatchObject({ reason: "quiet_hours" });
  });
});

describe("grants", () => {
  it("refuses out-of-bounds grants and members of other families", async () => {
    const family = await createFamily(testDb.db);
    const other = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const now = new Date(NOON_ISO);
    const base = { familyId: family.id, userId: kid.id, kind: "extra_turns" as const, now };
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    await expect(createGrant(testDb.db, { ...base, amount: 0, expiresAt: tomorrow })).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(createGrant(testDb.db, { ...base, amount: 1000, expiresAt: tomorrow })).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(createGrant(testDb.db, { ...base, amount: 5, expiresAt: new Date(now.getTime() - 1) })).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(
      createGrant(testDb.db, { ...base, amount: 5, expiresAt: new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000) }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(createGrant(testDb.db, { ...base, familyId: other.id, amount: 5, expiresAt: tomorrow })).rejects.toMatchObject({
      code: "member_not_found",
    });
    await expect(createGrant(testDb.db, { ...base, amount: 5, expiresAt: tomorrow })).resolves.toMatchObject({ amount: 5 });
  });
});

describe("recordUsage", () => {
  it("sums parallel increments without losing any", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    await Promise.all(
      Array.from({ length: 25 }, () =>
        recordUsage(testDb.db, { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 1, tokens: 10, costMicros: 7 }),
      ),
    );
    const [row] = await testDb.db
      .select()
      .from(usageDaily)
      .where(and(eq(usageDaily.userId, kid.id), eq(usageDaily.localDate, "2026-03-02")));
    expect(row).toMatchObject({ turns: 25, tokens: 250, costMicros: 175, familyId: family.id });
  });

  it("rejects bad input and rows of another family", async () => {
    const family = await createFamily(testDb.db);
    const other = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const base = { userId: kid.id, familyId: family.id, localDate: "2026-03-02", turns: 1, tokens: 1, costMicros: 1 };
    await expect(recordUsage(testDb.db, { ...base, turns: -1 })).rejects.toThrow();
    await expect(recordUsage(testDb.db, { ...base, localDate: "03/02/2026" })).rejects.toThrow();
    await recordUsage(testDb.db, base);
    await expect(recordUsage(testDb.db, { ...base, familyId: other.id })).rejects.toThrow(/another family/);
  });
});

describe("push muting", () => {
  it("mutes a kid during their quiet hours only, honouring extra time", async () => {
    const family = await createFamily(testDb.db);
    const kid = await member(family.id, "kid");
    const parent = await member(family.id, "parent");
    const night = new Date("2026-03-03T06:00:00Z"); // Mon 22:00
    expect(await isInQuietHours(testDb.db, { userId: kid.id, now: night })).toBe(true);
    expect(await isInQuietHours(testDb.db, { userId: kid.id, now: new Date(NOON_ISO) })).toBe(false);
    expect(await isInQuietHours(testDb.db, { userId: parent.id, now: night })).toBe(false);
    expect(await isInQuietHours(testDb.db, { userId: randomUUID(), now: night })).toBe(false);

    await createGrant(testDb.db, {
      familyId: family.id,
      userId: kid.id,
      kind: "extra_time",
      amount: 120,
      expiresAt: new Date("2026-03-03T08:00:00Z"),
      now: new Date(NOON_ISO),
    });
    expect(await isInQuietHours(testDb.db, { userId: kid.id, now: night })).toBe(false);
  });

  it("createShouldNotify returns a hook keyed by user id", async () => {
    const family = await createFamily(testDb.db);
    const parent = await member(family.id, "parent");
    const shouldNotify = createShouldNotify(testDb.db);
    // Parents have no quiet hours by default, so they are always notified.
    expect(await shouldNotify(parent.id)).toBe(true);
  });
});
