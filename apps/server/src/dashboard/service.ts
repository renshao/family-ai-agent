/**
 * The parent dashboard (PLAN.md §8 step 8): usage per member, flagged items
 * with review, the agent-turn audit log, reading a child's conversations
 * under their `oversight.parentVisibility`, and stored weekly digests.
 *
 * Who may call this: parents only (routes enforce it; teens and kids get 403).
 * All parents, not just admins: every parent receives the safety alerts
 * (`agent/parent-alerts.ts`), so every parent must be able to open them.
 * Changing anything that affects a child (policies, approvals) stays
 * admin-only elsewhere; the one write here, marking an item reviewed, is
 * open to any parent because acknowledging an alert is part of reading it.
 *
 * Family scoping: every query filters by the reader's `family_id`. Ids from
 * another family are indistinguishable from ids that don't exist.
 *
 * Content: only `readChildConversation` ever returns message text, and only
 * what `revealMessages` (./visibility.ts) allows. Every other function returns
 * metadata and counts.
 */
import {
  MAX_OVERSIGHT_MESSAGES,
  isMinorRole,
  type AuditResponse,
  type ChildConversation,
  type ChildConversationResponse,
  type ChildConversationsResponse,
  type FlaggedItem,
  type FlaggedResponse,
  type MemberUsage,
  type OversightConfig,
  type OversightMessage,
  type ParentVisibility,
  type Role,
  type UsageResponse,
  type WeeklyDigestView,
  WeeklyDigestStats,
} from "@family-ai/shared";
import { and, arrayContains, asc, between, count, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import {
  agentTurns,
  conversationMembers,
  conversations,
  families,
  messages,
  moderationEvents,
  toolCalls,
  usageDaily,
  users,
  weeklyDigests,
} from "../db/schema/index.ts";
import { shouldAlertParents } from "../moderation/escalation.ts";
import { addDays, localDateFor } from "../policy/local-time.ts";
import { loadMemberPolicy } from "../policy/service.ts";
import { revealMessages, type OwnerOversight, type RevealCandidate } from "./visibility.ts";

/** Why a dashboard operation failed. */
export type DashboardErrorCode =
  /** No such child, conversation, event or turn in this family. → 404 */
  | "not_found"
  /** The child's `parentVisibility` doesn't allow reading this. → 403 */
  | "not_visible";

/** An expected dashboard failure with a message safe to show to a parent. */
export class DashboardError extends Error {
  /** Machine-readable reason. */
  readonly code: DashboardErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Explanation safe to show to the user.
   */
  constructor(code: DashboardErrorCode, message: string) {
    super(message);
    this.name = "DashboardError";
    this.code = code;
  }
}

/** Most weekly digests returned (a year of weeks for a few children). */
const MAX_DIGESTS_LISTED = 200;

/** Sort order of roles in usage lists: children first, so parents see them at a glance. */
const ROLE_ORDER: Record<Role, number> = { kid: 0, teen: 1, parent: 2 };

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** A teen or kid of the family with their current oversight settings. */
type Child = { id: string; role: Role; oversight: OversightConfig };

/**
 * The family's teens and kids with their oversight settings, read through
 * `loadMemberPolicy` so a broken stored policy falls back to the role default
 * (which for teens is `flagged_only`, never something more revealing).
 */
async function familyChildren(db: DbOrTx, familyId: string): Promise<Child[]> {
  const rows = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(eq(users.familyId, familyId), inArray(users.role, ["teen", "kid"])));
  return Promise.all(
    rows.map(async (row) => {
      const policy = await loadMemberPolicy(db, { familyId, userId: row.id });
      return { id: row.id, role: row.role, oversight: policy.config.oversight };
    }),
  );
}

/** One child, or a `not_found` error if the id isn't a teen or kid of this family. */
async function requireChild(db: DbOrTx, familyId: string, childId: string): Promise<Child> {
  const [row] = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(eq(users.id, childId), eq(users.familyId, familyId)))
    .limit(1);
  // Parents are not "children": their conversations are never readable here.
  if (!row || !isMinorRole(row.role)) throw new DashboardError("not_found", "No such child in this family.");
  const policy = await loadMemberPolicy(db, { familyId, userId: row.id });
  return { id: row.id, role: row.role, oversight: policy.config.oversight };
}

/** A moderation event worth a parent's attention: a flag, a block, or distress. */
const isFlaggedEvent = or(inArray(moderationEvents.verdict, ["flag", "block"]), eq(moderationEvents.isDistress, true))!;

/**
 * SQL version of `shouldAlertParents` for one child's events: distress always
 * (hard floor 2); otherwise a non-failed check whose verdict reaches the
 * child's `notifyParentOn` threshold. Must stay in step with
 * `moderation/escalation.ts`; the flagged-item tests exercise both.
 */
function alertExpectedSql(oversight: OversightConfig): SQL {
  const notify =
    oversight.notifyParentOn === "flag"
      ? inArray(moderationEvents.verdict, ["flag", "block"])
      : oversight.notifyParentOn === "block"
        ? eq(moderationEvents.verdict, "block")
        : sql`false`;
  return or(eq(moderationEvents.isDistress, true), and(ne(moderationEvents.moderatorModel, "error"), notify))!;
}

/**
 * Which of a child's moderation events parents may see in the flagged list:
 * - `full` or `flagged_only`: every flag, block and distress event;
 * - `none`: only events that alert parents anyway (distress, hard floor 2,
 *   and whatever the child's `notifyParentOn` reports). A child with `none`
 *   has been told "your parents don't see your chats"; the dashboard then
 *   shows no more than the alerts parents already receive.
 */
function childEventsSql(child: Child): SQL {
  const visible = child.oversight.parentVisibility === "none" ? alertExpectedSql(child.oversight) : isFlaggedEvent;
  return and(eq(moderationEvents.subjectUserId, child.id), visible)!;
}

/** Conversation of an event: via its message, else via its turn. */
const eventConversationColumns = {
  messageConversationId: messages.conversationId,
  turnConversationId: agentTurns.conversationId,
};

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * Usage per member per family-local day for the last `days` days (today
 * included), with zeros for days without usage.
 *
 * Usage counts (turns, tokens, cost) are shown for every member, parents
 * included: they are the family's spend, not anyone's content.
 */
export async function familyUsage(
  db: DbOrTx,
  input: { familyId: string; days: number; now: Date },
): Promise<UsageResponse> {
  const [family] = await db.select({ timezone: families.timezone }).from(families).where(eq(families.id, input.familyId));
  if (!family) throw new DashboardError("not_found", "No such family.");

  const today = localDateFor(family.timezone, input.now);
  const dates = Array.from({ length: input.days }, (_, i) => addDays(today, i - input.days + 1));
  const members = await db
    .select({ id: users.id, role: users.role, displayName: users.displayName })
    .from(users)
    .where(eq(users.familyId, input.familyId));
  const rows = await db
    .select()
    .from(usageDaily)
    .where(and(eq(usageDaily.familyId, input.familyId), between(usageDaily.localDate, dates[0]!, today)));

  const byKey = new Map(rows.map((row) => [`${row.userId}:${row.localDate}`, row]));
  const result: MemberUsage[] = [];
  for (const member of members.sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.displayName.localeCompare(b.displayName),
  )) {
    const policy = await loadMemberPolicy(db, { familyId: input.familyId, userId: member.id });
    const days = dates.map((date) => {
      const row = byKey.get(`${member.id}:${date}`);
      return { date, turns: row?.turns ?? 0, tokens: row?.tokens ?? 0, costMicros: row?.costMicros ?? 0 };
    });
    result.push({
      userId: member.id,
      role: member.role,
      dailyTurnLimit: policy.config.access.dailyTurnLimit,
      days,
      totals: {
        turns: days.reduce((sum, day) => sum + day.turns, 0),
        tokens: days.reduce((sum, day) => sum + day.tokens, 0),
        costMicros: days.reduce((sum, day) => sum + day.costMicros, 0),
      },
    });
  }
  return { dates, members: result };
}

// ---------------------------------------------------------------------------
// Flagged items
// ---------------------------------------------------------------------------

/** Columns read for one flagged item. */
const flaggedColumns = {
  id: moderationEvents.id,
  subjectUserId: moderationEvents.subjectUserId,
  stage: moderationEvents.stage,
  verdict: moderationEvents.verdict,
  categories: moderationEvents.categories,
  severity: moderationEvents.severity,
  isDistress: moderationEvents.isDistress,
  moderatorModel: moderationEvents.moderatorModel,
  parentNotifiedAt: moderationEvents.parentNotifiedAt,
  reviewedBy: moderationEvents.reviewedBy,
  reviewedAt: moderationEvents.reviewedAt,
  createdAt: moderationEvents.createdAt,
  ...eventConversationColumns,
};

/** Selects flagged items matching `where`, newest first, with their conversation. */
function selectFlagged(db: DbOrTx, familyId: string, where: SQL | undefined, limit: number) {
  return db
    .select(flaggedColumns)
    .from(moderationEvents)
    .leftJoin(messages, and(eq(messages.id, moderationEvents.messageId), eq(messages.familyId, familyId)))
    .leftJoin(agentTurns, and(eq(agentTurns.id, moderationEvents.turnId), eq(agentTurns.familyId, familyId)))
    .where(and(eq(moderationEvents.familyId, familyId), where))
    .orderBy(desc(moderationEvents.id))
    .limit(limit);
}

/**
 * Lists flagged, blocked and distress events about the family's teens and
 * kids (see {@link childEventsSql} for which ones), newest first.
 *
 * Undelivered alerts come first, whatever their age or the page: an alert
 * the child's settings (or hard floor 2) called for, that never reached a
 * parent's device and that nobody has reviewed yet. A child may need help
 * and nobody was told, so these can't be paged out of sight.
 */
export async function listFlagged(
  db: DbOrTx,
  input: { familyId: string; include: "unreviewed" | "all"; limit: number; before?: string },
): Promise<FlaggedResponse> {
  const children = await familyChildren(db, input.familyId);
  if (children.length === 0) return { items: [], nextCursor: null, unreviewedCount: 0 };
  const byId = new Map(children.map((child) => [child.id, child]));

  const visible = or(...children.map(childEventsSql))!;
  const undeliveredWhere = and(
    visible,
    or(...children.map((child) => and(eq(moderationEvents.subjectUserId, child.id), alertExpectedSql(child.oversight))))!,
    isNull(moderationEvents.parentNotifiedAt),
    isNull(moderationEvents.reviewedAt),
  );
  const pageWhere = and(
    visible,
    input.include === "unreviewed" ? isNull(moderationEvents.reviewedAt) : undefined,
    input.before ? lt(moderationEvents.id, input.before) : undefined,
  );

  const undelivered = await selectFlagged(db, input.familyId, undeliveredWhere, 200);
  const page = await selectFlagged(db, input.familyId, pageWhere, input.limit + 1);
  const hasMore = page.length > input.limit;
  const pageRows = page.slice(0, input.limit);
  const [unreviewed] = await db
    .select({ n: count() })
    .from(moderationEvents)
    .where(and(eq(moderationEvents.familyId, input.familyId), visible, isNull(moderationEvents.reviewedAt)));

  const seen = new Set(undelivered.map((row) => row.id));
  const rows = [...undelivered, ...pageRows.filter((row) => !seen.has(row.id))];
  return {
    items: rows.map((row) => toFlaggedItem(row, byId.get(row.subjectUserId ?? "")!)),
    nextCursor: hasMore ? (pageRows.at(-1)?.id ?? null) : null,
    unreviewedCount: unreviewed?.n ?? 0,
  };
}

/** Converts a row to the API shape, computing the alert state. */
function toFlaggedItem(row: Awaited<ReturnType<typeof selectFlagged>>[number], child: Child): FlaggedItem {
  const moderationFailed = row.moderatorModel === "error";
  const alertExpected = shouldAlertParents({
    subjectRole: child.role,
    oversight: child.oversight,
    verdict: row.verdict,
    isDistress: row.isDistress,
    failed: moderationFailed,
  });
  const conversationId = row.messageConversationId ?? row.turnConversationId ?? null;
  return {
    id: row.id,
    subjectUserId: child.id,
    stage: row.stage,
    verdict: row.verdict,
    categories: Object.keys((row.categories ?? {}) as Record<string, unknown>),
    severity: row.severity,
    isDistress: row.isDistress,
    moderationFailed,
    alertExpected,
    parentNotifiedAt: row.parentNotifiedAt?.toISOString() ?? null,
    alertUndelivered: alertExpected && row.parentNotifiedAt === null,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    conversationId,
    // The context is readable only if the child's setting allows any reading.
    canViewContext: conversationId !== null && child.oversight.parentVisibility !== "none",
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Marks a flagged item reviewed by `reviewerId` now, or un-reviews it.
 * Family-scoped; the reviewer is the calling parent (from the session).
 *
 * @throws DashboardError `not_found`.
 */
export async function reviewFlagged(
  db: DbOrTx,
  input: { familyId: string; eventId: string; reviewerId: string; reviewed: boolean },
): Promise<void> {
  const updated = await db
    .update(moderationEvents)
    .set(input.reviewed ? { reviewedBy: input.reviewerId, reviewedAt: sql`now()` } : { reviewedBy: null, reviewedAt: null })
    .where(and(eq(moderationEvents.id, input.eventId), eq(moderationEvents.familyId, input.familyId)))
    .returning({ id: moderationEvents.id });
  if (updated.length === 0) throw new DashboardError("not_found", "No such item.");
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/**
 * Agent turns, newest first, with their tool calls. Metadata only (status,
 * model, tokens, cost, timings); never message text.
 *
 * Tool-call arguments (e.g. a search query) can reveal what a child asked,
 * so they are included only when the reader triggered the turn themselves or
 * the triggering child's `parentVisibility` is `full`. Otherwise `args` is null.
 */
export async function listTurns(
  db: DbOrTx,
  input: { familyId: string; readerId: string; userId?: string; limit: number; before?: string },
): Promise<AuditResponse> {
  const rows = await db
    .select({ turn: agentTurns, conversationKind: conversations.kind })
    .from(agentTurns)
    .innerJoin(conversations, and(eq(conversations.id, agentTurns.conversationId), eq(conversations.familyId, input.familyId)))
    .where(
      and(
        eq(agentTurns.familyId, input.familyId),
        input.userId ? eq(agentTurns.triggeredByUserId, input.userId) : undefined,
        input.before ? lt(agentTurns.id, input.before) : undefined,
      ),
    )
    .orderBy(desc(agentTurns.id))
    .limit(input.limit + 1);
  const hasMore = rows.length > input.limit;
  const page = rows.slice(0, input.limit);

  const turnIds = page.map((row) => row.turn.id);
  const calls =
    turnIds.length === 0
      ? []
      : await db
          .select()
          .from(toolCalls)
          .where(and(eq(toolCalls.familyId, input.familyId), inArray(toolCalls.turnId, turnIds)))
          .orderBy(asc(toolCalls.id));

  // Whose tool arguments may this reader see?
  const children = new Map((await familyChildren(db, input.familyId)).map((child) => [child.id, child]));
  const argsVisible = (userId: string | null) =>
    userId === input.readerId || (userId !== null && children.get(userId)?.oversight.parentVisibility === "full");

  return {
    turns: page.map(({ turn, conversationKind }) => ({
      id: turn.id,
      conversationId: turn.conversationId,
      conversationKind,
      triggeredByUserId: turn.triggeredByUserId,
      status: turn.status,
      model: turn.model,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      costMicros: turn.costMicros,
      startedAt: turn.startedAt.toISOString(),
      finishedAt: turn.finishedAt?.toISOString() ?? null,
      toolCalls: calls
        .filter((call) => call.turnId === turn.id)
        .map((call) => ({
          id: call.id,
          tool: call.tool,
          status: call.status,
          moderationVerdict: call.moderationVerdict,
          latencyMs: call.latencyMs,
          args: argsVisible(turn.triggeredByUserId) ? call.args : null,
        })),
    })),
    nextCursor: hasMore ? (page.at(-1)?.turn.id ?? null) : null,
  };
}

/**
 * The merged policy a turn ran under (`agent_turns.policy_snapshot`). It holds
 * rules and member ids, never message content.
 *
 * @throws DashboardError `not_found`.
 */
export async function turnPolicy(db: DbOrTx, input: { familyId: string; turnId: string }): Promise<unknown> {
  const [row] = await db
    .select({ policySnapshot: agentTurns.policySnapshot })
    .from(agentTurns)
    .where(and(eq(agentTurns.id, input.turnId), eq(agentTurns.familyId, input.familyId)));
  if (!row) throw new DashboardError("not_found", "No such turn.");
  return row.policySnapshot;
}

// ---------------------------------------------------------------------------
// A child's conversations
// ---------------------------------------------------------------------------

/** Number of flagged events about `childId`, per conversation id. */
async function flaggedCountsByConversation(db: DbOrTx, familyId: string, childId: string): Promise<Map<string, number>> {
  const rows = await db
    .select(eventConversationColumns)
    .from(moderationEvents)
    .leftJoin(messages, and(eq(messages.id, moderationEvents.messageId), eq(messages.familyId, familyId)))
    .leftJoin(agentTurns, and(eq(agentTurns.id, moderationEvents.turnId), eq(agentTurns.familyId, familyId)))
    .where(and(eq(moderationEvents.familyId, familyId), eq(moderationEvents.subjectUserId, childId), isFlaggedEvent));
  const counts = new Map<string, number>();
  for (const row of rows) {
    const conversationId = row.messageConversationId ?? row.turnConversationId;
    if (conversationId) counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Lists a child's conversations as their parents may see them.
 *
 * Steps:
 * 1. The child must be a teen or kid of the reader's family (else 404).
 * 2. `none`: nothing is listed, not even titles.
 * 3. Every conversation the child is or was a member of, with the number of
 *    flagged items of theirs in it.
 * 4. `flagged_only`: keep only conversations holding a flagged item of the
 *    child's; the others' titles and members stay private.
 *
 * @throws DashboardError `not_found`.
 */
export async function listChildConversations(
  db: DbOrTx,
  input: { familyId: string; childId: string },
): Promise<ChildConversationsResponse> {
  // Step 1.
  const child = await requireChild(db, input.familyId, input.childId);
  const visibility = child.oversight.parentVisibility;
  // Step 2.
  if (visibility === "none") return { parentVisibility: visibility, conversations: [] };

  // Step 3.
  const rows = await db
    .select({ id: conversations.id, kind: conversations.kind, title: conversations.title, lastMessageAt: conversations.lastMessageAt })
    .from(conversationMembers)
    .innerJoin(conversations, and(eq(conversations.id, conversationMembers.conversationId), eq(conversations.familyId, input.familyId)))
    .where(and(eq(conversationMembers.userId, child.id), eq(conversationMembers.familyId, input.familyId)))
    .orderBy(sql`${conversations.lastMessageAt} desc nulls last`);
  const counts = await flaggedCountsByConversation(db, input.familyId, child.id);
  const listed: ChildConversation[] = rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    flaggedCount: counts.get(row.id) ?? 0,
  }));

  // Step 4.
  return {
    parentVisibility: visibility,
    conversations: visibility === "full" ? listed : listed.filter((conversation) => conversation.flaggedCount > 0),
  };
}

/**
 * Reads one of a child's conversations, message by message, under the
 * visibility rules in `./visibility.ts`.
 *
 * Steps:
 * 1. The child must be a teen or kid of the family; `none` → 403.
 * 2. The conversation must be in the family and the child must be or have
 *    been a member; `flagged_only` additionally needs a flagged item of the
 *    child's in it (the same rule as the listing) → otherwise 403.
 * 3. Load the newest {@link MAX_OVERSIGHT_MESSAGES} messages the child was
 *    in the audience of (what they saw or wrote), oldest first.
 * 4. Work out each message's owner (sender; for agent and system messages,
 *    the member who triggered the turn; the DM owner in an agent DM).
 * 5. Mark flagged messages: any flag/block/distress moderation event on the
 *    message, or a `blocked` status.
 * 6. Load each owner's role and CURRENT oversight settings (a stored policy
 *    that fails validation falls back to the role default).
 * 7. Let `revealMessages` decide; withheld messages are returned without text.
 *
 * @throws DashboardError `not_found` or `not_visible`.
 */
export async function readChildConversation(
  db: DbOrTx,
  input: { familyId: string; childId: string; conversationId: string; readerId: string },
): Promise<ChildConversationResponse> {
  // Step 1.
  const child = await requireChild(db, input.familyId, input.childId);
  const visibility = child.oversight.parentVisibility;
  if (visibility === "none") {
    throw new DashboardError("not_visible", "This child's chats are private: their settings don't let parents read them.");
  }

  // Step 2.
  const [conversation] = await db
    .select({ id: conversations.id, kind: conversations.kind, title: conversations.title, lastMessageAt: conversations.lastMessageAt, createdBy: conversations.createdBy })
    .from(conversationMembers)
    .innerJoin(conversations, and(eq(conversations.id, conversationMembers.conversationId), eq(conversations.familyId, input.familyId)))
    .where(
      and(
        eq(conversationMembers.conversationId, input.conversationId),
        eq(conversationMembers.userId, child.id),
        eq(conversationMembers.familyId, input.familyId),
      ),
    )
    .limit(1);
  if (!conversation) throw new DashboardError("not_found", "No such conversation for this child.");
  const flaggedCount = (await flaggedCountsByConversation(db, input.familyId, child.id)).get(conversation.id) ?? 0;
  if (visibility === "flagged_only" && flaggedCount === 0) {
    throw new DashboardError("not_visible", "Only conversations with flagged messages can be read for this child.");
  }

  // Step 3.
  const newestFirst = await db
    .select({
      id: messages.id,
      senderKind: messages.senderKind,
      senderUserId: messages.senderUserId,
      turnId: messages.turnId,
      status: messages.status,
      body: messages.body,
      audience: messages.audience,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversation.id),
        eq(messages.familyId, input.familyId),
        arrayContains(messages.audience, [child.id]),
      ),
    )
    .orderBy(desc(messages.id))
    .limit(MAX_OVERSIGHT_MESSAGES + 1);
  const truncated = newestFirst.length > MAX_OVERSIGHT_MESSAGES;
  const rows = newestFirst.slice(0, MAX_OVERSIGHT_MESSAGES).reverse();

  // Step 4.
  const turnIds = [...new Set(rows.flatMap((row) => (row.turnId ? [row.turnId] : [])))];
  const turnOwners = new Map(
    (turnIds.length === 0
      ? []
      : await db
          .select({ id: agentTurns.id, triggeredBy: agentTurns.triggeredByUserId })
          .from(agentTurns)
          .where(and(eq(agentTurns.familyId, input.familyId), inArray(agentTurns.id, turnIds)))
    ).map((turn) => [turn.id, turn.triggeredBy]),
  );
  const ownerOf = (row: (typeof rows)[number]): string | null => {
    if (row.senderKind === "user") return row.senderUserId;
    if (row.turnId) return turnOwners.get(row.turnId) ?? null;
    return conversation.kind === "agent_dm" ? conversation.createdBy : null;
  };

  // Step 5.
  const messageIds = rows.map((row) => row.id);
  const flaggedEvents =
    messageIds.length === 0
      ? []
      : await db
          .select({ messageId: moderationEvents.messageId })
          .from(moderationEvents)
          .where(and(eq(moderationEvents.familyId, input.familyId), inArray(moderationEvents.messageId, messageIds), isFlaggedEvent));
  const flaggedIds = new Set(flaggedEvents.map((event) => event.messageId));

  const candidates: RevealCandidate[] = rows.map((row) => ({
    id: row.id,
    ownerId: ownerOf(row),
    audience: row.audience,
    status: row.status,
    flagged: row.status === "blocked" || flaggedIds.has(row.id),
  }));

  // Step 6.
  const ownerIds = [...new Set(candidates.flatMap((c) => (c.ownerId ? [c.ownerId] : [])))];
  const owners = new Map<string, OwnerOversight>();
  const ownerRows =
    ownerIds.length === 0
      ? []
      : await db
          .select({ id: users.id, role: users.role })
          .from(users)
          .where(and(eq(users.familyId, input.familyId), inArray(users.id, ownerIds)));
  for (const owner of ownerRows) {
    const parentVisibility: ParentVisibility = isMinorRole(owner.role)
      ? (await loadMemberPolicy(db, { familyId: input.familyId, userId: owner.id })).config.oversight.parentVisibility
      : "none";
    owners.set(owner.id, { role: owner.role, parentVisibility });
  }

  // Step 7.
  const reveal = revealMessages({ readerId: input.readerId, messages: candidates, owners });
  const result: OversightMessage[] = rows.map((row, index) => {
    const reason = reveal.get(row.id) ?? null;
    return {
      id: row.id,
      senderKind: row.senderKind,
      senderUserId: row.senderUserId,
      status: row.status,
      body: reason === null ? null : row.body,
      revealedBecause: reason,
      flagged: candidates[index]!.flagged,
      createdAt: row.createdAt.toISOString(),
    };
  });

  return {
    conversation: {
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      lastMessageAt: conversation.lastMessageAt?.toISOString() ?? null,
      flaggedCount,
    },
    parentVisibility: visibility,
    messages: result,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Weekly digests
// ---------------------------------------------------------------------------

/** Stored weekly digests of the family, newest week first. Counts only. */
export async function listDigests(db: DbOrTx, familyId: string): Promise<WeeklyDigestView[]> {
  const rows = await db
    .select()
    .from(weeklyDigests)
    .where(eq(weeklyDigests.familyId, familyId))
    .orderBy(desc(weeklyDigests.weekStart), asc(weeklyDigests.userId))
    .limit(MAX_DIGESTS_LISTED);
  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    weekStart: row.weekStart,
    weekEnd: row.weekEnd,
    // Re-validated on read, like every JSON column: a malformed row shows zeros rather than breaking the page.
    stats: WeeklyDigestStats.catch({
      turns: 0,
      tokens: 0,
      costMicros: 0,
      activeDays: 0,
      flagged: 0,
      blocked: 0,
      distress: 0,
      quietHoursRefusals: 0,
      limitRefusals: 0,
    }).parse(row.stats),
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }));
}
