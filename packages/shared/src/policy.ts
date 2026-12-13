/**
 * Policy configuration (PLAN.md §6.1) and the effective policy an agent turn
 * runs under (§6.2).
 *
 * Each member has one stored `PolicyConfig`. In a conversation, the server
 * merges the configs of everyone present into an `EffectivePolicy`: access
 * rules come from the person who triggered the agent, content/tool/behaviour
 * rules are the strictest of everyone, because everyone reads the reply.
 *
 * This file defines only the *shape*. Role-specific hard floors (§6.4), the
 * role defaults (§6.5) and the merge rules live in `policy-rules.ts`, and the
 * agent loop re-checks the floors at runtime whatever is stored.
 */
import { z } from "zod";
import { MODERATION_ACTIONS, ROLES } from "./enums.ts";

/** Current version of the policy config format. Bump it with a migration of stored configs. */
export const POLICY_SCHEMA_VERSION = 1;

/** A moderation action for one content category: allow < flag < block. */
export const PolicyAction = z.enum(MODERATION_ACTIONS);
export type PolicyAction = z.infer<typeof PolicyAction>;

/** Local wall-clock time "HH:MM", 24-hour, in the family's time zone. */
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM, 24-hour.");

/**
 * A quiet-hours window, or null for none. `start` is in the evening of the
 * keyed day and `end` the next morning when `end` < `start` (e.g. 21:00–07:00);
 * a window with `end` > `start` lies within one day.
 */
export const QuietWindow = z
  .object({
    /** When quiet hours begin, local time. */
    start: LocalTime,
    /** When quiet hours end, local time (next day if earlier than `start`). */
    end: LocalTime,
  })
  .nullable();
export type QuietWindow = z.infer<typeof QuietWindow>;

/** Days of the week, as keys of `quietHours`. Index matches `Date#getDay()` (0 = Sunday). */
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Content presets. Only a UI shortcut: the category actions are what is enforced. */
export const CONTENT_PRESETS = ["strict", "standard", "relaxed"] as const;
export type ContentPreset = (typeof CONTENT_PRESETS)[number];

/**
 * Content categories a parent can set an action for. There is deliberately no
 * `sexual` category: explicit sexual content is always blocked (hard floor 1).
 */
export const CONTENT_CATEGORIES = [
  "sexEducation",
  "violence",
  "selfHarm",
  "hate",
  "harassment",
  "illicit",
  "profanity",
  "matureThemes",
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

/** Tutor mode for schoolwork-like requests (§6.3), ordered least to most strict. */
export const TUTOR_MODES = ["off", "guide", "strict"] as const;
export type TutorMode = (typeof TUTOR_MODES)[number];

/** How simply the agent writes, ordered least to most simple. */
export const READING_LEVELS = ["adult", "teen", "child"] as const;
export type ReadingLevel = (typeof READING_LEVELS)[number];

/** Web search modes, ordered least to most strict: open > safe > allowlist > off. */
export const WEB_SEARCH_MODES = ["open", "safe", "allowlist", "off"] as const;
export type WebSearchMode = (typeof WEB_SEARCH_MODES)[number];

/** Calendar access levels, ordered least to most permissive: none < read < propose < write. */
export const CALENDAR_LEVELS = ["none", "read", "propose", "write"] as const;
export type CalendarLevel = (typeof CALENDAR_LEVELS)[number];

/** How much of a child's chats their parents can read in the dashboard. */
export const PARENT_VISIBILITIES = ["full", "flagged_only", "none"] as const;
export type ParentVisibility = (typeof PARENT_VISIBILITIES)[number];

/** Lowest moderation outcome that alerts parents: `flag` alerts on more than `block`. */
export const NOTIFY_PARENT_ON = ["distress", "block", "flag"] as const;
export type NotifyParentOn = (typeof NOTIFY_PARENT_ON)[number];

/** Access rules. Not merged: the triggering member's own rules apply. */
export const AccessConfig = z.object({
  /**
   * Quiet hours per day, keyed by the evening they start (so `fri` covers
   * Friday night into Saturday morning). During quiet hours the agent won't
   * reply to this member, and their push notifications are muted.
   */
  quietHours: z.object({
    /** Sunday evening (a school night). */
    sun: QuietWindow,
    /** Monday evening. */
    mon: QuietWindow,
    /** Tuesday evening. */
    tue: QuietWindow,
    /** Wednesday evening. */
    wed: QuietWindow,
    /** Thursday evening. */
    thu: QuietWindow,
    /** Friday evening (weekend). */
    fri: QuietWindow,
    /** Saturday evening (weekend). */
    sat: QuietWindow,
  }),
  /** Agent turns this member may trigger per local day; null for unlimited. */
  dailyTurnLimit: z.number().int().positive().nullable(),
  /** Hidden backstop: model spend per local day in USD; null for no cap. */
  dailyCostCapUsd: z.number().positive().nullable(),
});
export type AccessConfig = z.infer<typeof AccessConfig>;

/** Content rules. Merged: the strictest action per category wins. */
export const ContentConfig = z.object({
  /** Which preset the parent last picked. A UI label only; never enforced on its own. */
  preset: z.enum(CONTENT_PRESETS),
  /** Action per category (allow < flag < block). */
  categories: z.object({
    /** Factual health, puberty, anatomy and consent education. Never explicit content. */
    sexEducation: PolicyAction,
    /** Descriptions of violence, weapons, gore. */
    violence: PolicyAction,
    /** Self-harm and suicide. Teens and kids: never `allow`, always escalated (hard floor 2). */
    selfHarm: PolicyAction,
    /** Hateful content about protected groups. */
    hate: PolicyAction,
    /** Bullying, insults and threats aimed at a person. */
    harassment: PolicyAction,
    /** Drugs, alcohol, weapons acquisition, crime how-tos. */
    illicit: PolicyAction,
    /** Swearing and crude language. */
    profanity: PolicyAction,
    /** Dark or adult themes (death, horror, relationships) that aren't otherwise covered. */
    matureThemes: PolicyAction,
  }),
  /** Extra rules in a parent's own words, e.g. "No spoilers for Harry Potter". Merged: all apply. */
  customRules: z.array(z.string().trim().min(1).max(300)).max(20),
});
export type ContentConfig = z.infer<typeof ContentConfig>;

/** Which models the agent uses. Ids are OpenRouter model ids. */
export const ModelsConfig = z.object({
  /** Chat model for replies, e.g. "anthropic/claude-haiku-5.5". */
  chat: z.string().min(1),
  /** Image-generation model, or null when image generation has no model configured. */
  image: z.string().min(1).nullable(),
  /** Moderation model that judges content against the merged policy. */
  moderation: z.string().min(1),
});
export type ModelsConfig = z.infer<typeof ModelsConfig>;

/** How the agent behaves. Taken from the most restrictive member present. */
export const BehaviorConfig = z.object({
  /** Models used for this member's conversations. */
  models: ModelsConfig,
  /** Tutor mode for schoolwork-like requests (§6.3). */
  tutorMode: z.enum(TUTOR_MODES),
  /** How simply the agent writes. */
  readingLevel: z.enum(READING_LEVELS),
  /** Whether replies may stream token by token. Merged: only if everyone allows it (minors' replies are moderated before anyone sees them). */
  streamReplies: z.boolean(),
});
export type BehaviorConfig = z.infer<typeof BehaviorConfig>;

/** Tool permissions. Merged: strictest wins. */
export const ToolsConfig = z.object({
  /** Web search mode. Kids at most `allowlist`, teens at most `safe` (hard floor 4). */
  webSearch: z.enum(WEB_SEARCH_MODES),
  /** Domains searchable in `allowlist` mode, e.g. "wikipedia.org" (subdomains included). */
  domainAllowlist: z.array(z.string().trim().toLowerCase().min(1).max(253)).max(200),
  /** Whether the agent may generate images. */
  imageGen: z.boolean(),
  /** Family calendar access. Kids never get `write` (hard floor 5). */
  calendar: z.enum(CALENDAR_LEVELS),
  /** Whether replies get a text-to-speech play button. */
  tts: z.boolean(),
});
export type ToolsConfig = z.infer<typeof ToolsConfig>;

/** Parental oversight of this member. Not merged: it is about this person. */
export const OversightConfig = z.object({
  /** How much of this member's chats parents can read in the dashboard. */
  parentVisibility: z.enum(PARENT_VISIBILITIES),
  /** Lowest moderation outcome that alerts parents. Distress always alerts for minors (hard floor 2). */
  notifyParentOn: z.enum(NOTIFY_PARENT_ON),
  /** Whether parents get a weekly usage summary for this member. */
  weeklySummary: z.boolean(),
});
export type OversightConfig = z.infer<typeof OversightConfig>;

/**
 * One member's stored policy (`policies.config`). Validated on every read and
 * write. Role-specific hard floors are checked separately (they depend on the
 * member's role, which is not part of the config).
 */
export const PolicyConfig = z.object({
  /** Format version; see {@link POLICY_SCHEMA_VERSION}. */
  schemaVersion: z.literal(POLICY_SCHEMA_VERSION),
  /** Quiet hours and daily limits. Not merged. */
  access: AccessConfig,
  /** Content categories and custom rules. Merged: strictest wins. */
  content: ContentConfig,
  /** Models, tutor mode, reading level, streaming. Most restrictive member's. */
  behavior: BehaviorConfig,
  /** Tool permissions. Merged: strictest wins. */
  tools: ToolsConfig,
  /** Parental oversight of this member. Not merged. */
  oversight: OversightConfig,
});
export type PolicyConfig = z.infer<typeof PolicyConfig>;

/**
 * The policy one agent turn runs under, built by merging everyone present
 * (§6.2) and stored in `agent_turns.policy_snapshot`.
 */
export const EffectivePolicy = z.object({
  /** Format version of the configs it was merged from. */
  schemaVersion: z.literal(POLICY_SCHEMA_VERSION),
  /** The triggering member's own access rules (not merged). */
  access: AccessConfig,
  /**
   * Merged content rules: strictest action per category, all custom rules
   * combined. `customRules` has no 20-rule cap here: it is the union of every
   * member's rules, and dropping one to fit a cap would silently weaken a
   * parent's setting.
   */
  content: ContentConfig.extend({
    /** Every present member's custom rules, de-duplicated. All of them apply. */
    customRules: z.array(z.string().trim().min(1).max(300)),
  }),
  /** Behaviour of the most restrictive member, with streaming and tutor mode merged. */
  behavior: BehaviorConfig,
  /** Merged tool permissions: strictest of everyone. */
  tools: ToolsConfig,
  /**
   * Most restrictive role among the humans present (kid > teen > parent).
   * Hard floors are applied against this role at runtime, whatever the
   * stored policies say.
   */
  strictestRole: z.enum(ROLES),
  /** Ids of the human members present when the turn ran (the audience of the reply). */
  memberIds: z.array(z.string()),
  /** Id of the member who triggered the turn. */
  triggeredByUserId: z.string(),
});
export type EffectivePolicy = z.infer<typeof EffectivePolicy>;
