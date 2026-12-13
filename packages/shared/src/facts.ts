/**
 * Family profile facts (PLAN.md §8 step 6): things parents tell the agent
 * about the family, each with an audience of the members allowed to know it.
 *
 * A fact reaches the agent only in conversations where everyone present is
 * in its audience (the visibility rule, PLAN.md §5). So "Mia's birthday
 * present is a bike" with an audience of just the parents never comes up
 * when Mia is in the conversation.
 */
import { z } from "zod";

/** Longest fact, in characters. Facts go into every matching prompt, so they stay short. */
export const FACT_MAX_LENGTH = 500;

/** Most facts a family may store; keeps the per-turn prompt bounded. */
export const MAX_FACTS_PER_FAMILY = 200;

/** Suggested categories for the editor. Free text is allowed; these are just the common ones. */
export const FACT_CATEGORY_SUGGESTIONS = ["general", "schedule", "school", "health", "food", "people", "home"] as const;

/** Body of `POST /api/facts` and `PUT /api/facts/:id`. */
export const FactInput = z.object({
  /** The fact in plain language, as the agent will read it. */
  content: z.string().trim().min(1).max(FACT_MAX_LENGTH),
  /** Grouping for the editor, e.g. "schedule". Lowercased; defaults to "general". */
  category: z.string().trim().toLowerCase().min(1).max(40).default("general"),
  /**
   * Ids of the members allowed to know this fact. Must be non-empty and all
   * in the family. The agent may mention it only when everyone present is listed.
   */
  audience: z.array(z.uuid()).min(1).max(50),
});
export type FactInput = z.infer<typeof FactInput>;

/** One fact as returned to parents. */
export const FactView = z.object({
  /** Fact id (UUIDv7). */
  id: z.string(),
  /** The fact text. */
  content: z.string(),
  /** Editor grouping. */
  category: z.string(),
  /** Member ids allowed to know the fact. */
  audience: z.array(z.string()),
  /** `parent` (typed in the editor) or `learned` (post-MVP). */
  source: z.enum(["parent", "learned"]),
  /** Member who created it, or null if they've since been removed. */
  createdBy: z.string().nullable(),
  /** Last edit time (ISO 8601). */
  updatedAt: z.string(),
});
export type FactView = z.infer<typeof FactView>;
