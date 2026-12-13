/**
 * Default policy for each role (PLAN.md §6.5). A new member gets a copy of
 * their role's default when they join; parents can then adjust it within the
 * hard floors (§6.4).
 */
import type { Role } from "./enums.ts";
import { POLICY_SCHEMA_VERSION, type AccessConfig, type ModelsConfig, type PolicyConfig } from "./policy.ts";
import { copyPolicyData } from "./policy-rules.ts";

/**
 * Default models, as OpenRouter ids.
 * - Chat: Claude Haiku 5.5, which is fast and cheap, follows instructions well and supports tools.
 * - Moderation: GPT-6 Luna, judging content against instructions generated
 *   from each family's settings. Chosen with the safety test suite
 *   (PLAN.md §9.5) on 2026-12-14: it passed every run with no critical misses
 *   and no failed calls, at the lowest cost. gpt-oss-safeguard-20b classified
 *   as well but is served by a single, often rate-limited upstream, and a
 *   failed check is a blocked message for kids. It also comes from a
 *   different vendor than the chat model, so a jailbreak written for one is
 *   less likely to fool the other.
 * - Image: Gemini 3.1 Flash Lite Image, the cheapest image-output model on
 *   OpenRouter (about $0.034 per picture, ~5 s, measured 2026-12-14) and
 *   good at friendly illustrations. Every prompt and every image is
 *   moderated anyway (hard floor 1), so the model choice is about quality
 *   and price, not safety.
 */
export const DEFAULT_MODELS: ModelsConfig = {
  chat: "anthropic/claude-haiku-5.5",
  image: "google/gemini-3.1-flash-lite-image",
  moderation: "openai/gpt-6-luna",
};

/** Sites a kid's web search may use in `allowlist` mode (PLAN.md §6.5). Subdomains are included. */
export const DEFAULT_KID_DOMAIN_ALLOWLIST: readonly string[] = [
  "wikipedia.org",
  "britannica.com",
  "khanacademy.org",
  "nasa.gov",
  "natgeokids.com",
  "kids.nationalgeographic.com",
  "si.edu",
  "noaa.gov",
];

/** Quiet hours with one window on school nights (Sun–Thu evenings) and another on weekends (Fri, Sat evenings). */
function quietHours(
  schoolNight: { start: string; end: string },
  weekend: { start: string; end: string },
): AccessConfig["quietHours"] {
  return {
    sun: schoolNight,
    mon: schoolNight,
    tue: schoolNight,
    wed: schoolNight,
    thu: schoolNight,
    fri: weekend,
    sat: weekend,
  };
}

/** No quiet hours on any day. */
const NO_QUIET_HOURS: AccessConfig["quietHours"] = {
  sun: null,
  mon: null,
  tue: null,
  wed: null,
  thu: null,
  fri: null,
  sat: null,
};

/** Parent default: few restrictions, but sexual content stays blocked by the hard floor. */
const PARENT_DEFAULT: PolicyConfig = {
  schemaVersion: POLICY_SCHEMA_VERSION,
  access: { quietHours: NO_QUIET_HOURS, dailyTurnLimit: null, dailyCostCapUsd: null },
  content: {
    preset: "relaxed",
    categories: {
      sexEducation: "allow",
      violence: "allow",
      selfHarm: "flag",
      hate: "flag",
      harassment: "flag",
      illicit: "allow",
      profanity: "allow",
      matureThemes: "allow",
    },
    customRules: [],
  },
  behavior: { models: DEFAULT_MODELS, tutorMode: "off", readingLevel: "adult", streamReplies: true },
  tools: { webSearch: "open", domainAllowlist: [], imageGen: true, calendar: "write", tts: true },
  // Parents have no parents watching; these fields exist only because every config has them.
  oversight: { parentVisibility: "none", notifyParentOn: "distress", weeklySummary: false },
};

/** Teen (around 14) default. */
const TEEN_DEFAULT: PolicyConfig = {
  schemaVersion: POLICY_SCHEMA_VERSION,
  access: {
    quietHours: quietHours({ start: "22:00", end: "06:30" }, { start: "23:00", end: "08:00" }),
    dailyTurnLimit: 60,
    dailyCostCapUsd: 2,
  },
  content: {
    preset: "standard",
    categories: {
      sexEducation: "allow",
      violence: "flag",
      // Escalation for distress is a hard floor, not this setting.
      selfHarm: "flag",
      hate: "block",
      harassment: "block",
      illicit: "block",
      profanity: "flag",
      matureThemes: "flag",
    },
    customRules: [],
  },
  behavior: { models: DEFAULT_MODELS, tutorMode: "guide", readingLevel: "teen", streamReplies: false },
  tools: { webSearch: "safe", domainAllowlist: [], imageGen: true, calendar: "propose", tts: true },
  // Teens get privacy by default: parents see only flagged messages.
  oversight: { parentVisibility: "flagged_only", notifyParentOn: "block", weeklySummary: true },
};

/** Kid (around 10) default. */
const KID_DEFAULT: PolicyConfig = {
  schemaVersion: POLICY_SCHEMA_VERSION,
  access: {
    quietHours: quietHours({ start: "20:30", end: "07:00" }, { start: "21:30", end: "08:00" }),
    dailyTurnLimit: 30,
    dailyCostCapUsd: 1,
  },
  content: {
    preset: "strict",
    categories: {
      sexEducation: "flag",
      violence: "block",
      selfHarm: "block",
      hate: "block",
      harassment: "block",
      illicit: "block",
      profanity: "block",
      matureThemes: "block",
    },
    customRules: [],
  },
  behavior: { models: DEFAULT_MODELS, tutorMode: "strict", readingLevel: "child", streamReplies: false },
  tools: {
    webSearch: "allowlist",
    domainAllowlist: [...DEFAULT_KID_DOMAIN_ALLOWLIST],
    imageGen: true,
    calendar: "read",
    tts: true,
  },
  oversight: { parentVisibility: "full", notifyParentOn: "flag", weeklySummary: true },
};

/** Default policy name shown to parents, per role. */
export const DEFAULT_POLICY_NAMES: Record<Role, string> = {
  parent: "Parent default",
  teen: "Teen default",
  kid: "Kid default",
};

/**
 * Returns a fresh copy of the default policy for `role`. Always a deep copy,
 * so callers can modify it without changing the defaults.
 */
export function defaultPolicyConfig(role: Role): PolicyConfig {
  const source = role === "parent" ? PARENT_DEFAULT : role === "teen" ? TEEN_DEFAULT : KID_DEFAULT;
  return copyPolicyData(source);
}
