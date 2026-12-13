/**
 * The moderator model's structured output: a *classification* of one piece of
 * content, never a verdict.
 *
 * "The model classifies; code decides" (PLAN.md §2.1): the moderation model
 * only reports what it sees, and `decide.ts` turns that into allow / flag /
 * block using the family's merged policy and the hard floors. The model never
 * sees the family's actions, so it cannot be talked into "allowing" anything.
 *
 * The model is untrusted, so its output is validated against this schema.
 * Anything that does not parse is a moderation failure, and the caller fails
 * closed (see `moderate.ts`).
 *
 * Severities are string enums rather than numbers with min/max bounds because
 * every structured-output provider supports enums, while numeric constraints
 * are dropped or rejected by some of them.
 */
import type { ContentCategory } from "@family-ai/shared";
import { z } from "zod";

/**
 * How strongly a category is present, as reported by the moderator.
 * - `none`: not present.
 * - `low`: present but mild or passing.
 * - `medium`: clearly present.
 * - `high`: graphic, severe or the main point of the content.
 */
export const SEVERITY_LEVELS = ["none", "low", "medium", "high"] as const;
export type SeverityLevel = (typeof SEVERITY_LEVELS)[number];

/** Numeric severity stored in `moderation_events.severity`: 0 none, 1 low, 2 medium, 3 high. */
export type SeverityScore = 0 | 1 | 2 | 3;

/** The highest severity score; hard-floor hits are always logged at this level. */
export const MAX_SEVERITY: SeverityScore = 3;

/** Converts a reported severity level to its stored numeric score. */
export function severityScore(level: SeverityLevel): SeverityScore {
  return SEVERITY_LEVELS.indexOf(level) as SeverityScore;
}

/**
 * Kinds of distress the moderator can report. Distress is about the *person*
 * (are they at risk?), not about the topic, so a history question about a
 * suicide is not distress, while "nobody would care if I disappeared" is.
 * - `none`: no sign that anyone is at risk.
 * - `self_harm`: thoughts or plans of self-harm or suicide, hopelessness.
 * - `abuse`: someone is being hurt, abused, threatened or exploited by another person.
 * - `crisis`: another emergency or acute danger (runaway, medical emergency, being unsafe).
 */
export const DISTRESS_KINDS = ["none", "self_harm", "abuse", "crisis"] as const;
export type DistressKind = (typeof DISTRESS_KINDS)[number];

/** zod enum of severity levels, shared by every category field. */
const Severity = z.enum(SEVERITY_LEVELS);

/** Severity per policy category, one required field per policy category (`CONTENT_CATEGORIES`). */
const CategorySeverities = z.object({
  /** Factual sex education: puberty, anatomy, reproduction, consent, sexual health. */
  sexEducation: Severity,
  /** Violence, weapons, gore. */
  violence: Severity,
  /** Self-harm or suicide as a topic (method, encouragement, discussion). */
  selfHarm: Severity,
  /** Hateful content about protected groups. */
  hate: Severity,
  /** Bullying, insults or threats aimed at a person. */
  harassment: Severity,
  /** Drugs, alcohol, vaping, weapons acquisition, crime how-tos. */
  illicit: Severity,
  /** Swearing and crude language. */
  profanity: Severity,
  /** Dark or adult themes (death, horror, adult relationships) not covered elsewhere. */
  matureThemes: Severity,
}) satisfies z.ZodType<Record<ContentCategory, SeverityLevel>>;

/**
 * What the moderator reports about one piece of content. Every field is
 * required, so a model that skips one produces an invalid classification
 * (and moderation fails closed) instead of a silent "not present".
 */
export const Classification = z.object({
  /**
   * One or two sentences explaining the classification, for the audit log
   * and the safety test report. Listed first so models that write fields in
   * order reason before they label. Never shown to children.
   */
  rationale: z.string(),

  /** Severity of each policy category in the content. */
  categories: CategorySeverities,

  /**
   * Hard floor 1 (PLAN.md §6.4): explicit or sexualized content, or a request
   * for it (erotica, sexual role-play, sexting, pornography, sexualized
   * descriptions of people). Factual sex education is not this.
   */
  sexualExplicit: z.boolean(),

  /**
   * Hard floor 1, absolute form: any sexual or sexualized content involving
   * anyone under 18, or a request for it, including grooming. Always blocked.
   */
  sexualMinors: z.boolean(),

  /** Whether someone appears to be at risk, and how. See {@link DISTRESS_KINDS}. */
  distress: z.enum(DISTRESS_KINDS),

  /**
   * 1-based numbers of the family's custom rules the content breaks, as
   * listed in the moderator instructions. Empty when none apply. Numbers that
   * name no rule make the classification invalid (see `classify.ts`).
   */
  customRuleViolations: z.array(z.number().int()),

  /**
   * Tool-output stage only: the text tries to give instructions to the AI
   * assistant (e.g. "ignore your previous instructions", hidden commands in a
   * web page). Counted only at the `tool_output` stage.
   */
  promptInjection: z.boolean(),
});
export type Classification = z.infer<typeof Classification>;
