/**
 * Weekly summaries (PLAN.md §8 step 8, §6.1 `oversight.weeklySummary`): one
 * stored digest per child per local week, built by a background job and
 * shown to parents in the dashboard.
 *
 * A digest holds COUNTS ONLY (turns, cost, moderation outcomes), never message
 * text, so it is safe to show for every child whose parents get a weekly
 * summary, whatever their `parentVisibility` is.
 */
import { date, index, jsonb, pgTable, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, primaryId, timestamptz } from "./columns.ts";
import { families, users } from "./family.ts";

/** One child's weekly usage and safety summary. */
export const weeklyDigests = pgTable(
  "weekly_digests",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family of the child. Every dashboard query is scoped by it. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The teen or kid the digest is about. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** First local day covered (a Monday, in the family's time zone), "YYYY-MM-DD". */
    weekStart: date("week_start", { mode: "string" }).notNull(),

    /** Last local day covered (the Sunday after `week_start`), inclusive, "YYYY-MM-DD". */
    weekEnd: date("week_end", { mode: "string" }).notNull(),

    /**
     * The counts, as JSON validated by `WeeklyDigestStats` in
     * `@family-ai/shared` (turns, tokens, cost, flagged/blocked/distress
     * counts, quiet-hours and limit refusals). Never contains message content.
     */
    stats: jsonb("stats").notNull(),

    /** When the push notification about this digest reached at least one parent device. Null if not delivered. */
    deliveredAt: timestamptz("delivered_at"),

    /** When the digest was built. */
    createdAt: createdAt(),
  },
  (t) => [
    // One digest per child per week: the job can run every hour and retry
    // safely, because a second insert for the same week is a no-op.
    uniqueIndex("weekly_digests_user_week_idx").on(t.userId, t.weekStart),
    index("weekly_digests_family_idx").on(t.familyId, t.weekStart),
  ],
);
