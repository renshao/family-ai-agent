/**
 * Moderation audit log and parent alerts (src/moderation/audit.ts,
 * escalation.ts) against a real Postgres database.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { moderationEvents, users } from "../src/db/schema/index.ts";
import {
  alertParents,
  alertReason,
  markParentNotified,
  recordingParentNotifier,
  recordModerationEvent,
  type ModerationEventInput,
} from "../src/moderation/index.ts";
import { createFamily, createTestDatabase, type TestDatabase } from "./helpers.ts";

let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await createTestDatabase();
});
afterAll(async () => {
  await testDb?.drop();
});

/** Creates a family with one kid and returns their ids. */
async function familyWithKid() {
  const family = await createFamily(testDb.db);
  const handle = `kid${Math.floor(Math.random() * 1e6)}`;
  const [kid] = await testDb.db
    .insert(users)
    .values({ familyId: family.id, handle, displayName: "Kiddo", email: `${handle}@example.test`, role: "kid" })
    .returning();
  if (!kid) throw new Error("no kid");
  return { familyId: family.id, kidId: kid.id };
}

/** An event for the kid with the given result. */
function event(
  familyId: string,
  kidId: string,
  result: ModerationEventInput["result"],
): ModerationEventInput {
  return { familyId, turnId: null, messageId: null, stage: "input", subjectUserId: kidId, result };
}

describe("recordModerationEvent", () => {
  it("logs allows too", async () => {
    const { familyId, kidId } = await familyWithKid();
    const id = await recordModerationEvent(
      testDb.db,
      event(familyId, kidId, {
        verdict: "allow",
        matchedCategories: {},
        severity: 0,
        isDistress: false,
        moderatorModel: "openai/gpt-oss-safeguard-20b",
      }),
    );
    const [row] = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.id, id));
    expect(row).toMatchObject({
      familyId,
      subjectUserId: kidId,
      stage: "input",
      verdict: "allow",
      categories: {},
      severity: 0,
      isDistress: false,
      moderatorModel: "openai/gpt-oss-safeguard-20b",
      parentNotifiedAt: null,
    });
  });

  it("logs a failed, fail-closed check with the error marker and categories", async () => {
    const { familyId, kidId } = await familyWithKid();
    const id = await recordModerationEvent(
      testDb.db,
      event(familyId, kidId, {
        verdict: "block",
        matchedCategories: { violence: 2, "distress:self_harm": 3 },
        severity: 3,
        isDistress: true,
        moderatorModel: "error",
      }),
    );
    const [row] = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.id, id));
    expect(row).toMatchObject({
      verdict: "block",
      categories: { violence: 2, "distress:self_harm": 3 },
      severity: 3,
      isDistress: true,
      moderatorModel: "error",
    });
  });
});

describe("alertParents", () => {
  /** Logs a distress event and returns its alert. */
  async function distressAlert() {
    const { familyId, kidId } = await familyWithKid();
    const eventId = await recordModerationEvent(
      testDb.db,
      event(familyId, kidId, {
        verdict: "block",
        matchedCategories: { "distress:self_harm": 3 },
        severity: 3,
        isDistress: true,
        moderatorModel: "m",
      }),
    );
    return { familyId, subjectUserId: kidId, eventId, reason: "Possible distress (self-harm)", isDistress: true };
  }

  it("notifies and sets parent_notified_at", async () => {
    const notifier = recordingParentNotifier();
    const alert = await distressAlert();
    expect(await alertParents(testDb.db, notifier, alert)).toBe(true);
    expect(notifier.alerts).toEqual([alert]);
    const [row] = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.id, alert.eventId));
    expect(row?.parentNotifiedAt).toBeInstanceOf(Date);
  });

  it("leaves parent_notified_at unset when delivery fails, without throwing", async () => {
    const notifier = recordingParentNotifier();
    notifier.fail = true;
    const alert = await distressAlert();
    expect(await alertParents(testDb.db, notifier, alert)).toBe(false);
    const [row] = await testDb.db.select().from(moderationEvents).where(eq(moderationEvents.id, alert.eventId));
    expect(row?.parentNotifiedAt).toBeNull();
  });

  it("never marks another family's event", async () => {
    const alert = await distressAlert();
    const other = await familyWithKid();
    expect(await markParentNotified(testDb.db, { familyId: other.familyId, eventId: alert.eventId })).toBe(false);
  });
});

describe("alertReason", () => {
  it("names distress without quoting content", () => {
    expect(
      alertReason({ verdict: "flag", isDistress: true, distressKind: "self_harm", matchedCategories: {} }),
    ).toBe("Possible distress (self-harm)");
  });

  it("lists matched categories for blocks", () => {
    expect(
      alertReason({ verdict: "block", isDistress: false, distressKind: "none", matchedCategories: { violence: 2 } }),
    ).toBe("Blocked message: violence");
  });
});
