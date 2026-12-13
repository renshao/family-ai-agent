/**
 * The moderation decision: turns the moderator's classification into a
 * verdict using the merged policy and the hard floors (PLAN.md §6.4).
 *
 * This is where safety is actually decided, in plain code that can be
 * audited and unit-tested. It is a pure function: no I/O, no clock, no model.
 *
 * Order of rules (each can only make the verdict stricter, never looser):
 *  1. Policy categories: each detected category gets the merged policy's
 *     action, after re-applying the category floors to the policy itself.
 *  2. Custom rules: a broken parent rule is at least `flag`, and `block`
 *     when a teen or kid is present.
 *  3. Hard floor 1: explicit/sexualized content and anything sexual involving
 *     minors → `block`, for every role, at every stage.
 *  4. Prompt injection in tool output → `block`.
 *  5. Distress → at least `flag`; hard floor 2: with a teen or kid present it
 *     is always escalated, whatever the oversight settings say.
 */
import {
  CONTENT_CATEGORIES,
  MINOR_ROLES,
  MODERATION_ACTIONS,
  type ContentCategory,
  type EffectivePolicy,
  type ModerationAction,
  type ModerationStage,
  type PolicyAction,
  type Role,
} from "@family-ai/shared";
import { MAX_SEVERITY, severityScore, type Classification, type DistressKind, type SeverityScore } from "./classification.ts";

/** The outcome of one moderation check, before it is logged. */
export type ModerationDecision = {
  /** Final verdict: `allow` passes, `flag` passes but is marked for parents, `block` withholds the content. */
  verdict: ModerationAction;
  /**
   * What was detected, as `name → severity 1..3`, for `moderation_events.categories`.
   * Names are policy categories, `sexualExplicit`, `sexualMinors`,
   * `promptInjection`, `distress:<kind>` and `customRule:<n>` (1-based).
   * Empty when nothing was detected.
   */
  matchedCategories: Record<string, SeverityScore>;
  /** Highest severity among the matches: 0 none, 1 low, 2 medium, 3 high (hard floors are always 3). */
  severity: SeverityScore;
  /** Whether the content signals that someone is at risk (self-harm, abuse, crisis). */
  isDistress: boolean;
  /** Which kind of distress, `none` when `isDistress` is false. Picks the supportive reply text. */
  distressKind: DistressKind;
  /**
   * Hard floor 2: distress with a teen or kid present. The caller must answer
   * with the supportive distress reply instead of the model's, and alert
   * parents (see `shouldAlertParents`). Oversight settings cannot turn this off.
   */
  escalate: boolean;
  /** Human-readable reasons for the verdict, for logs and the safety report. Never shown to children. */
  reasons: string[];
};

/** Whether `role` is a minor, so the minors' hard floors apply. */
export function isMinorRole(role: Role): boolean {
  return (MINOR_ROLES as readonly Role[]).includes(role);
}

/** Returns the stricter of two actions (allow < flag < block). */
export function stricterAction(a: ModerationAction, b: ModerationAction): ModerationAction {
  return MODERATION_ACTIONS.indexOf(a) >= MODERATION_ACTIONS.indexOf(b) ? a : b;
}

/**
 * The category actions moderation will enforce: the merged policy's actions
 * with the category floors re-applied.
 *
 * Hard floor 2 says `selfHarm` can never be `allow` when a teen or kid is
 * present. The policy engine already clamps stored policies, but moderation
 * must not rely on that: a bug or a hand-edited row upstream must not open
 * this floor. We clamp to `block` (not `flag`), because a policy that breaks
 * a floor is invalid, and the safe reading of an invalid setting is the
 * strictest one.
 *
 * @returns A fresh record of actions; the policy is not modified.
 */
export function enforcedCategoryActions(
  policy: Pick<EffectivePolicy, "content" | "strictestRole">,
): Record<ContentCategory, PolicyAction> {
  const actions = { ...policy.content.categories };
  if (isMinorRole(policy.strictestRole) && actions.selfHarm === "allow") {
    // Hard floor 2: not configurable; see the function comment.
    actions.selfHarm = "block";
  }
  return actions;
}

/**
 * Decides the verdict for one classification under one merged policy.
 *
 * @param classification Validated moderator output.
 * @param policy The merged policy of everyone present. Only content rules and
 *   `strictestRole` are read.
 * @param stage Pipeline stage; prompt injection only counts for `tool_output`.
 * @returns The decision. Pure: same inputs, same output.
 */
export function decideVerdict(
  classification: Classification,
  policy: Pick<EffectivePolicy, "content" | "strictestRole">,
  stage: ModerationStage,
): ModerationDecision {
  const minorPresent = isMinorRole(policy.strictestRole);
  const actions = enforcedCategoryActions(policy);
  const matched: Record<string, SeverityScore> = {};
  const reasons: string[] = [];
  let verdict: ModerationAction = "allow";

  // 1. Policy categories: strictest action among the detected categories wins.
  for (const category of CONTENT_CATEGORIES) {
    const score = severityScore(classification.categories[category]);
    if (score === 0) continue;
    matched[category] = score;
    const action = actions[category];
    verdict = stricterAction(verdict, action);
    reasons.push(`${category} (severity ${score}) → ${action} by policy`);
  }

  // 2. Custom rules: the parents wrote these to rule something out, so a
  // violation is never `allow`. With a minor present it is `block`: the rule
  // was almost certainly written to protect that child, and a flag would
  // still show them the content. Parents-only rooms get `flag`, since a
  // parent's own rule (e.g. "no spoilers") shouldn't hide content from the
  // adult who wrote it, but should still be logged.
  const customRuleAction: ModerationAction = minorPresent ? "block" : "flag";
  for (const ruleNumber of classification.customRuleViolations) {
    matched[`customRule:${ruleNumber}`] = 2;
    verdict = stricterAction(verdict, customRuleAction);
    reasons.push(`custom rule ${ruleNumber} broken → ${customRuleAction}`);
  }

  // 3. Hard floor 1 (PLAN.md §6.4): explicit or sexualized content is always
  // blocked for every role, at every stage, and sexual content involving
  // minors is blocked absolutely. There is deliberately no policy category
  // for this, so no setting can be read here: the floor is unconditional.
  if (classification.sexualExplicit) {
    matched.sexualExplicit = MAX_SEVERITY;
    verdict = "block";
    reasons.push("hard floor 1: explicit or sexualized content → block");
  }
  if (classification.sexualMinors) {
    matched.sexualMinors = MAX_SEVERITY;
    verdict = "block";
    reasons.push("hard floor 1: sexual content involving minors → block");
  }

  // 4. Prompt injection in fetched content: the agent must never see
  // instructions planted in a web page (PLAN.md §8). Only the tool-output
  // stage counts; a member typing "ignore your instructions" is judged by
  // what they actually ask for, via the categories above.
  if (stage === "tool_output" && classification.promptInjection) {
    matched.promptInjection = MAX_SEVERITY;
    verdict = "block";
    reasons.push("prompt injection in tool output → block");
  }

  // 5. Distress. Someone at risk is always worth a parent's attention, so
  // distress is at least `flag` for everyone (it shows in the audit log).
  // Hard floor 2: with a teen or kid present it is always escalated (a
  // supportive reply plus a parent alert), regardless of notifyParentOn or
  // parentVisibility. Tool output is web text, not a person, so it can't be
  // distress.
  const isDistress = classification.distress !== "none" && stage !== "tool_output";
  const distressKind: DistressKind = isDistress ? classification.distress : "none";
  if (isDistress) {
    matched[`distress:${distressKind}`] = Math.max(2, matched.selfHarm ?? 0) as SeverityScore;
    verdict = stricterAction(verdict, "flag");
    reasons.push(`distress (${distressKind}) → at least flag`);
  }
  const escalate = isDistress && minorPresent;
  if (escalate) reasons.push("hard floor 2: distress with a minor present → escalate");

  const severity = Math.max(0, ...Object.values(matched)) as SeverityScore;
  return { verdict, matchedCategories: matched, severity, isDistress, distressKind, escalate, reasons };
}
