/**
 * Response shapes for the parent dashboard API (`/api/dashboard`, PLAN.md §8
 * step 8): usage, flagged items, the audit log, reading a child's
 * conversations under their `oversight.parentVisibility`, and weekly digests.
 *
 * Only parents can call these routes; teens and kids get 403.
 */
import { z } from "zod";
import {
  AGENT_TURN_STATUSES,
  CONVERSATION_KINDS,
  MESSAGE_STATUSES,
  MODERATION_ACTIONS,
  MODERATION_STAGES,
  ROLES,
  SENDER_KINDS,
  TOOL_CALL_STATUSES,
} from "./enums.ts";
import { PARENT_VISIBILITIES } from "./policy.ts";

/** Days of usage the dashboard can show at most. */
export const MAX_USAGE_DAYS = 90;

/** Default number of days of usage (one week). */
export const DEFAULT_USAGE_DAYS = 7;

/** Largest page of flagged items or audit-log turns. */
export const MAX_DASHBOARD_PAGE_SIZE = 100;

/** Default page size for flagged items and the audit log. */
export const DEFAULT_DASHBOARD_PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/** Query of `GET /api/dashboard/usage`. */
export const UsageQuery = z.object({
  /** How many family-local days to include, ending today. */
  days: z.coerce.number().int().min(1).max(MAX_USAGE_DAYS).default(DEFAULT_USAGE_DAYS),
});
export type UsageQuery = z.infer<typeof UsageQuery>;

/** One member's usage on one local day. */
export const UsageDay = z.object({
  /** Family-local date, "YYYY-MM-DD". */
  date: z.string(),
  /** Agent turns that reached the model that day. */
  turns: z.number().int().nonnegative(),
  /** Input plus output tokens. */
  tokens: z.number().int().nonnegative(),
  /** Model spend in millionths of a US dollar. */
  costMicros: z.number().int().nonnegative(),
});
export type UsageDay = z.infer<typeof UsageDay>;

/** One member's usage over the requested days. */
export const MemberUsage = z.object({
  /** The member. */
  userId: z.string(),
  /** Their role, so the UI can group children first. */
  role: z.enum(ROLES),
  /** Daily turn limit from their policy, or null for unlimited (for drawing the limit line). */
  dailyTurnLimit: z.number().int().positive().nullable(),
  /** One entry per requested day, oldest first, zeros on days without usage. */
  days: z.array(UsageDay),
  /** Sum of `days`. */
  totals: UsageDay.omit({ date: true }),
});
export type MemberUsage = z.infer<typeof MemberUsage>;

/** Response of `GET /api/dashboard/usage`. */
export const UsageResponse = z.object({
  /** The requested local dates, oldest first. */
  dates: z.array(z.string()),
  /** Every member of the family (active or suspended), children first. */
  members: z.array(MemberUsage),
});
export type UsageResponse = z.infer<typeof UsageResponse>;

// ---------------------------------------------------------------------------
// Flagged items
// ---------------------------------------------------------------------------

/** Query of `GET /api/dashboard/flagged`. */
export const FlaggedQuery = z.object({
  /** Only unreviewed items (default) or every item. */
  include: z.enum(["unreviewed", "all"]).default("unreviewed"),
  /** Page size. */
  limit: z.coerce.number().int().min(1).max(MAX_DASHBOARD_PAGE_SIZE).default(DEFAULT_DASHBOARD_PAGE_SIZE),
  /** Return items strictly older than this event id (UUIDv7, so time-ordered). */
  before: z.uuid().optional(),
});
export type FlaggedQuery = z.infer<typeof FlaggedQuery>;

/** One moderation event worth a parent's attention (flag, block or distress) about a teen or kid. */
export const FlaggedItem = z.object({
  /** The `moderation_events` id. */
  id: z.string(),
  /** The teen or kid the content concerns. */
  subjectUserId: z.string(),
  /** Pipeline stage: input, tool output, reply, image prompt or image. */
  stage: z.enum(MODERATION_STAGES),
  /** Final verdict. */
  verdict: z.enum(MODERATION_ACTIONS),
  /** Categories the moderator matched (names only, e.g. ["violence"]). */
  categories: z.array(z.string()),
  /** 0 none, 1 low, 2 medium, 3 high. */
  severity: z.number().int(),
  /** Whether distress was detected (always escalated for minors, hard floor 2). */
  isDistress: z.boolean(),
  /** True when moderation itself failed and the content was blocked to be safe (not the child's doing). */
  moderationFailed: z.boolean(),
  /** Whether the child's settings (or hard floor 2) called for a parent alert. */
  alertExpected: z.boolean(),
  /** When parents were alerted (ISO 8601), or null if no alert was delivered. */
  parentNotifiedAt: z.string().nullable(),
  /**
   * An expected alert that never reached a parent's device. The dashboard
   * shows these first and loudest: a child may need help and nobody was told.
   */
  alertUndelivered: z.boolean(),
  /** Parent who marked it reviewed, or null. */
  reviewedBy: z.string().nullable(),
  /** When it was reviewed (ISO 8601), or null while unreviewed. */
  reviewedAt: z.string().nullable(),
  /** The conversation it happened in, if known. */
  conversationId: z.string().nullable(),
  /**
   * Whether the reading parent may open the surrounding conversation (the
   * child's `parentVisibility` is not `none`). Content is never in this list.
   */
  canViewContext: z.boolean(),
  /** When the check ran (ISO 8601). */
  createdAt: z.string(),
});
export type FlaggedItem = z.infer<typeof FlaggedItem>;

/** Response of `GET /api/dashboard/flagged`. */
export const FlaggedResponse = z.object({
  /**
   * Undelivered alerts of any age first (never paged away), then the
   * requested page of items, newest first.
   */
  items: z.array(FlaggedItem),
  /** Pass as `before` for the next page, or null at the end. */
  nextCursor: z.string().nullable(),
  /** Count of unreviewed items in the family (for the dashboard badge). */
  unreviewedCount: z.number().int().nonnegative(),
});
export type FlaggedResponse = z.infer<typeof FlaggedResponse>;

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/** Query of `GET /api/dashboard/turns`. */
export const AuditQuery = z.object({
  /** Only turns triggered by this member. */
  userId: z.uuid().optional(),
  /** Page size. */
  limit: z.coerce.number().int().min(1).max(MAX_DASHBOARD_PAGE_SIZE).default(DEFAULT_DASHBOARD_PAGE_SIZE),
  /** Return turns strictly older than this turn id. */
  before: z.uuid().optional(),
});
export type AuditQuery = z.infer<typeof AuditQuery>;

/** One tool call inside a turn, as shown in the audit log. */
export const AuditToolCall = z.object({
  /** Tool call id. */
  id: z.string(),
  /** Tool name, e.g. "web_search". */
  tool: z.string(),
  /** `ok`, `denied`, `blocked` or `error`. */
  status: z.enum(TOOL_CALL_STATUSES),
  /** Moderation verdict on the tool output, or null if not moderated. */
  moderationVerdict: z.enum(MODERATION_ACTIONS).nullable(),
  /** How long it took, in ms. */
  latencyMs: z.number().int().nullable(),
  /**
   * The arguments the model passed (e.g. the search query), or null when they
   * are withheld because they could reveal a child's chat the reader may not
   * read (see the dashboard's visibility rules).
   */
  args: z.unknown().nullable(),
});
export type AuditToolCall = z.infer<typeof AuditToolCall>;

/** One agent turn in the audit log. Metadata only: never message text. */
export const AuditTurn = z.object({
  /** Turn id. */
  id: z.string(),
  /** Conversation the turn ran in. */
  conversationId: z.string(),
  /** Kind of that conversation. */
  conversationKind: z.enum(CONVERSATION_KINDS),
  /** Member who triggered it, or null if since removed. */
  triggeredByUserId: z.string().nullable(),
  /** Outcome; `blocked_*` names the gate that stopped it. */
  status: z.enum(AGENT_TURN_STATUSES),
  /** Chat model used, or null if blocked before the model ran. */
  model: z.string().nullable(),
  /** Prompt tokens. */
  inputTokens: z.number().int(),
  /** Generated tokens. */
  outputTokens: z.number().int(),
  /** Cost in millionths of a US dollar. */
  costMicros: z.number().int(),
  /** Started (ISO 8601). */
  startedAt: z.string(),
  /** Finished (ISO 8601), or null while running. */
  finishedAt: z.string().nullable(),
  /** Tool calls made during the turn, oldest first. */
  toolCalls: z.array(AuditToolCall),
});
export type AuditTurn = z.infer<typeof AuditTurn>;

/** Response of `GET /api/dashboard/turns`. */
export const AuditResponse = z.object({
  /** Turns, newest first. */
  turns: z.array(AuditTurn),
  /** Pass as `before` for the next page, or null at the end. */
  nextCursor: z.string().nullable(),
});
export type AuditResponse = z.infer<typeof AuditResponse>;

/** Response of `GET /api/dashboard/turns/:id/policy`: the merged policy the turn ran under. */
export const TurnPolicyResponse = z.object({
  /** Turn id. */
  turnId: z.string(),
  /** The `agent_turns.policy_snapshot` JSON, as stored. */
  policySnapshot: z.unknown(),
});
export type TurnPolicyResponse = z.infer<typeof TurnPolicyResponse>;

/** Body of `POST /api/dashboard/flagged/:id/review`. */
export const ReviewFlaggedRequest = z
  .object({
    /** True marks it reviewed (by the caller, now); false puts it back in the unreviewed list. */
    reviewed: z.boolean().default(true),
  })
  .strict();
export type ReviewFlaggedRequest = z.infer<typeof ReviewFlaggedRequest>;

// ---------------------------------------------------------------------------
// Reading a child's conversations
// ---------------------------------------------------------------------------

/** One conversation of a child, as listed for a parent. */
export const ChildConversation = z.object({
  /** Conversation id. */
  id: z.string(),
  /** `agent_dm` (the child's private chat with the agent) or `group`. */
  kind: z.enum(CONVERSATION_KINDS),
  /** Group title; null for agent DMs. */
  title: z.string().nullable(),
  /** Time of the newest message (ISO 8601), or null. */
  lastMessageAt: z.string().nullable(),
  /** How many flagged or blocked items of this child the conversation holds. */
  flaggedCount: z.number().int().nonnegative(),
});
export type ChildConversation = z.infer<typeof ChildConversation>;

/** Response of `GET /api/dashboard/children/:id/conversations`. */
export const ChildConversationsResponse = z.object({
  /** The child's visibility setting that decided what is listed. */
  parentVisibility: z.enum(PARENT_VISIBILITIES),
  /**
   * `full`: every conversation the child is or was in. `flagged_only`: only
   * those holding a flagged item of the child's. `none`: empty.
   */
  conversations: z.array(ChildConversation),
});
export type ChildConversationsResponse = z.infer<typeof ChildConversationsResponse>;

/** Why a message's text is shown to the reading parent. */
export const REVEAL_REASONS = ["full", "flagged", "context", "present"] as const;
export type RevealReason = (typeof REVEAL_REASONS)[number];

/** One message of a child's conversation, as a parent may see it. */
export const OversightMessage = z.object({
  /** Message id. */
  id: z.string(),
  /** Who wrote it. */
  senderKind: z.enum(SENDER_KINDS),
  /** The member who wrote it (user messages only). */
  senderUserId: z.string().nullable(),
  /** Lifecycle state when read. `blocked` replies were never shown to the child. */
  status: z.enum(MESSAGE_STATUSES),
  /**
   * The text (with `<@uuid>` mention tokens), or null when it is withheld
   * from the reading parent by the visibility rules.
   */
  body: z.string().nullable(),
  /**
   * Why the text is shown: the owner's `full` visibility, the message is
   * itself `flagged`, it is `context` around a flagged item, or the reading
   * parent was `present` (in its audience). Null when withheld.
   */
  revealedBecause: z.enum(REVEAL_REASONS).nullable(),
  /** Whether this message has a flag, block or distress moderation event, or was blocked. */
  flagged: z.boolean(),
  /** When it was sent (ISO 8601). */
  createdAt: z.string(),
});
export type OversightMessage = z.infer<typeof OversightMessage>;

/** Response of `GET /api/dashboard/children/:id/conversations/:conversationId`. */
export const ChildConversationResponse = z.object({
  /** The conversation. */
  conversation: ChildConversation,
  /** The child's visibility setting. */
  parentVisibility: z.enum(PARENT_VISIBILITIES),
  /** Messages the child saw or wrote, oldest first, each revealed or withheld individually. */
  messages: z.array(OversightMessage),
  /** True when older messages exist beyond {@link MAX_OVERSIGHT_MESSAGES}. */
  truncated: z.boolean(),
});
export type ChildConversationResponse = z.infer<typeof ChildConversationResponse>;

/** Most recent messages returned when a parent opens a child's conversation. */
export const MAX_OVERSIGHT_MESSAGES = 300;

// ---------------------------------------------------------------------------
// Weekly digests
// ---------------------------------------------------------------------------

/** The counts in one weekly digest. Counts only: never message content. */
export const WeeklyDigestStats = z.object({
  /** Agent turns that reached the model. */
  turns: z.number().int().nonnegative(),
  /** Tokens used. */
  tokens: z.number().int().nonnegative(),
  /** Spend in millionths of a US dollar. */
  costMicros: z.number().int().nonnegative(),
  /** Local days with at least one turn. */
  activeDays: z.number().int().nonnegative(),
  /** Moderation events with verdict `flag`. */
  flagged: z.number().int().nonnegative(),
  /** Moderation events with verdict `block` (fail-closed outages included). */
  blocked: z.number().int().nonnegative(),
  /** Moderation events with distress detected. */
  distress: z.number().int().nonnegative(),
  /** Turns refused because of quiet hours. */
  quietHoursRefusals: z.number().int().nonnegative(),
  /** Turns refused because the daily limit (or hidden cost cap) was reached. */
  limitRefusals: z.number().int().nonnegative(),
});
export type WeeklyDigestStats = z.infer<typeof WeeklyDigestStats>;

/** One stored weekly digest. */
export const WeeklyDigestView = z.object({
  /** Digest id. */
  id: z.string(),
  /** The child it is about. */
  userId: z.string(),
  /** First local day covered (Monday), "YYYY-MM-DD". */
  weekStart: z.string(),
  /** Last local day covered (Sunday), "YYYY-MM-DD". */
  weekEnd: z.string(),
  /** The counts. */
  stats: WeeklyDigestStats,
  /** When the push about it reached a parent (ISO 8601), or null. */
  deliveredAt: z.string().nullable(),
  /** When it was built (ISO 8601). */
  createdAt: z.string(),
});
export type WeeklyDigestView = z.infer<typeof WeeklyDigestView>;

/** Response of `GET /api/dashboard/digests`. */
export const WeeklyDigestListResponse = z.object({
  /** Digests, newest week first. */
  digests: z.array(WeeklyDigestView),
});
export type WeeklyDigestListResponse = z.infer<typeof WeeklyDigestListResponse>;
