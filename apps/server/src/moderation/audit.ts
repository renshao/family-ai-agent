/**
 * The moderation audit log (`moderation_events`, PLAN.md §5).
 *
 * Every check at every stage is written here, allows included, so parents
 * can see in the dashboard exactly what was checked, what was found, and
 * which model (or `"error"`, for a failed check) decided. Rows are only ever
 * inserted by the server; the agent has no way to write or edit them.
 *
 * Family scoping: every row carries `family_id`, and the update that marks a
 * parent alert is scoped by both event id and family id, so a wrong id from
 * another family can never touch this family's log.
 */
import type { ModerationStage } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { moderationEvents } from "../db/schema/index.ts";
import type { ModerationResult } from "./moderate.ts";

/** What to log for one moderation check. */
export type ModerationEventInput = {
  /** Family the check ran for. */
  familyId: string;
  /** Agent turn the check belongs to, or null outside a turn. */
  turnId: string | null;
  /** Message that was checked (the member's input or the agent's reply), if it has been saved. */
  messageId: string | null;
  /** Pipeline stage of the check. */
  stage: ModerationStage;
  /** Member the content concerns: who wrote it, or who triggered the turn. Parent alerts are about them. */
  subjectUserId: string | null;
  /** The result returned by `moderate()`. */
  result: Pick<ModerationResult, "verdict" | "matchedCategories" | "severity" | "isDistress" | "moderatorModel">;
};

/**
 * Writes one moderation event.
 *
 * @returns The new event's id (needed to alert parents and to mark the alert sent).
 * @throws Database errors. The caller should treat a failed audit write as a
 *   failed turn: content whose check cannot be logged must not be posted.
 */
export async function recordModerationEvent(db: DbOrTx, input: ModerationEventInput): Promise<string> {
  const [row] = await db
    .insert(moderationEvents)
    .values({
      familyId: input.familyId,
      turnId: input.turnId,
      messageId: input.messageId,
      stage: input.stage,
      subjectUserId: input.subjectUserId,
      verdict: input.result.verdict,
      categories: input.result.matchedCategories,
      severity: input.result.severity,
      isDistress: input.result.isDistress,
      moderatorModel: input.result.moderatorModel,
    })
    .returning({ id: moderationEvents.id });
  if (!row) throw new Error("moderation event insert returned no row");
  return row.id;
}

/**
 * Records that parents were alerted about an event (sets `parent_notified_at`).
 * Scoped by family as well as id.
 *
 * @returns True if the event was found and updated.
 */
export async function markParentNotified(
  db: DbOrTx,
  input: { familyId: string; eventId: string; at?: Date },
): Promise<boolean> {
  const updated = await db
    .update(moderationEvents)
    .set({ parentNotifiedAt: input.at ?? new Date() })
    .where(and(eq(moderationEvents.id, input.eventId), eq(moderationEvents.familyId, input.familyId)))
    .returning({ id: moderationEvents.id });
  return updated.length > 0;
}
