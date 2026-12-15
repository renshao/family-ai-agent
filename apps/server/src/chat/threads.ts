/**
 * Reply threads (PLAN.md §11): validating a thread root, computing the
 * summary a root shows in the main timeline, announcing summary changes, and
 * the low-level parts of following a thread (follower rows, read markers,
 * unread counts).
 *
 * Threads are one level deep, like Slack's. A reply's `parent_message_id` is
 * always a top-level message in the same conversation and family; replying
 * to a reply is refused rather than re-pointed, so the rule stays easy to
 * audit.
 *
 * Visibility is unchanged by threads: a reply is an ordinary message with
 * its own `audience` (the members present when it was posted), and every
 * rule that applies to messages applies to replies.
 *
 * Unread replies, for a member who follows a thread and hasn't muted it:
 * visible replies from others, newer than their thread read marker, sent
 * since they started following AND since they (last) joined the
 * conversation, while they are still a current member. "Since they started
 * following" means a member @mentioned in reply 5 isn't handed replies 1–4
 * as unread. (A follower row created in the same transaction as a reply has
 * the same `now()`, so `>=` includes that reply.)
 *
 * Posting and listing replies live in `messages.ts`, and the member-facing
 * follow actions in `thread-follows.ts`; this module depends on neither.
 */
import type { ThreadFollow, ThreadSummary } from "@family-ai/shared";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { conversationMembers, messages, threadFollowers } from "../db/schema/index.ts";
import { ChatError, notFound } from "./errors.ts";
import type { ChatServices } from "./services.ts";

/** Identifies a thread root to validate. All ids come from trusted lookups or the route. */
export type ThreadRootTarget = {
  /** Family of the conversation; from the session or a family-scoped lookup. */
  familyId: string;
  /** Conversation the reply is being posted in. */
  conversationId: string;
  /** The message the reply is meant to go under. */
  rootId: string;
};

/**
 * Share-locks a message and checks it can take a new reply. Call inside the
 * posting transaction: the lock makes a concurrent hide (which updates the
 * row) wait, so a reply can't be added under a root in the instant it is
 * removed.
 *
 * Rules, each with its reason:
 * - same family AND conversation: a message id from another conversation
 *   (even one the poster belongs to) must not pull the reply across rooms;
 * - top-level: threads are one level deep;
 * - not a system notice: "it's bedtime" isn't a conversation starter;
 * - visible: you can't reply to a placeholder (pending, withheld, removed).
 *   Existing replies under a root that is removed later stay readable.
 *
 * @throws ChatError `not_found` if there is no such message in this
 *   conversation and family; `invalid_request` for a reply, a system notice
 *   or a message that isn't visible.
 */
export async function lockThreadRoot(
  tx: DbOrTx,
  target: ThreadRootTarget,
): Promise<{ senderUserId: string | null }> {
  const [root] = await tx
    .select({
      parentMessageId: messages.parentMessageId,
      senderKind: messages.senderKind,
      senderUserId: messages.senderUserId,
      status: messages.status,
    })
    .from(messages)
    .where(
      and(
        eq(messages.id, target.rootId),
        eq(messages.conversationId, target.conversationId),
        eq(messages.familyId, target.familyId),
      ),
    )
    .for("share")
    .limit(1);
  if (!root) throw notFound("Message");
  if (root.parentMessageId !== null) {
    throw new ChatError("invalid_request", "Reply in the thread of the first message, not to a reply.");
  }
  if (root.senderKind === "system") throw new ChatError("invalid_request", "You can't reply to a notice.");
  if (root.status !== "visible") throw new ChatError("invalid_request", "That message can't be replied to.");
  return { senderUserId: root.senderUserId };
}

/**
 * Computes thread summaries for several roots, counting VISIBLE replies only
 * (a pending, withheld or removed reply never shows up in a summary).
 *
 * @param familyId Family of the roots; replies of any other family are ignored.
 * @returns Map from root id to its summary. Roots without visible replies
 *   are absent from the map (their summary is null).
 */
export async function loadThreadSummaries(
  db: DbOrTx,
  familyId: string,
  rootIds: readonly string[],
): Promise<Map<string, ThreadSummary>> {
  const result = new Map<string, ThreadSummary>();
  if (rootIds.length === 0) return result;
  const rows = await db
    .select({
      rootId: messages.parentMessageId,
      replyCount: sql<number>`count(*)::int`,
      lastReplyAt: sql<Date>`max(${messages.createdAt})`.mapWith(messages.createdAt),
      // Member senders in reply order (UUIDv7 ids sort by time); de-duplicated below.
      senderIds: sql<string[]>`coalesce(array_agg(${messages.senderUserId} order by ${messages.id}) filter (where ${messages.senderUserId} is not null), '{}')`,
      agentReplied: sql<boolean>`bool_or(${messages.senderKind} = 'agent')`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.familyId, familyId),
        inArray(messages.parentMessageId, [...rootIds]),
        eq(messages.status, "visible"),
      ),
    )
    .groupBy(messages.parentMessageId);

  for (const row of rows) {
    if (!row.rootId) continue;
    result.set(row.rootId, {
      replyCount: row.replyCount,
      lastReplyAt: row.lastReplyAt.toISOString(),
      replierIds: [...new Set(row.senderIds)],
      agentReplied: row.agentReplied,
    });
  }
  return result;
}

/**
 * Recomputes one thread's summary and publishes `thread.updated` to the
 * conversation's current members. Best effort: the change it describes is
 * already saved, so failures are logged, never thrown.
 */
export async function publishThreadSummary(
  chat: ChatServices,
  target: ThreadRootTarget,
): Promise<void> {
  try {
    const summary = (await loadThreadSummaries(chat.db, target.familyId, [target.rootId])).get(target.rootId) ?? null;
    await chat.realtime.publishToConversation(target.conversationId, {
      type: "thread.updated",
      conversationId: target.conversationId,
      rootId: target.rootId,
      thread: summary,
    });
  } catch (error) {
    console.error(`Thread summary publish for ${target.rootId} failed.`, error);
  }
}

// ---------------------------------------------------------------------------
// Following
// ---------------------------------------------------------------------------

/**
 * Makes members follow a thread. Members who already have a row keep it
 * unchanged, so a member who muted the thread stays muted.
 *
 * @param input.userIds Members to add. Callers pass only CURRENT members of
 *   the conversation (from the posting transaction's audience).
 */
export async function followThread(
  tx: DbOrTx,
  input: { familyId: string; rootId: string; userIds: readonly string[] },
): Promise<void> {
  if (input.userIds.length === 0) return;
  await tx
    .insert(threadFollowers)
    .values(input.userIds.map((userId) => ({ rootMessageId: input.rootId, userId, familyId: input.familyId })))
    .onConflictDoNothing();
}

/**
 * Moves a follower's read marker in a thread forward to `messageId`. Never
 * moves it backwards, so an old device catching up can't resurrect unread
 * replies. Members who don't follow the thread have no marker: no-op.
 *
 * @returns Whether the marker moved.
 */
export async function moveThreadReadMarker(
  tx: DbOrTx,
  input: { familyId: string; rootId: string; userId: string; messageId: string },
): Promise<boolean> {
  const moved = await tx
    .update(threadFollowers)
    .set({ lastReadReplyId: input.messageId })
    .where(
      and(
        eq(threadFollowers.familyId, input.familyId),
        eq(threadFollowers.rootMessageId, input.rootId),
        eq(threadFollowers.userId, input.userId),
        sql`(${threadFollowers.lastReadReplyId} IS NULL OR ${threadFollowers.lastReadReplyId} < ${input.messageId})`,
      ),
    )
    .returning({ userId: threadFollowers.userId });
  return moved.length > 0;
}

/**
 * The caller's follow state for several roots: one entry per root they have
 * a follower row for, with unread counts (0 when muted).
 *
 * @param member The member and their family; every query is scoped by both.
 */
export async function loadThreadFollows(
  db: DbOrTx,
  member: { id: string; familyId: string },
  rootIds: readonly string[],
): Promise<ThreadFollow[]> {
  if (rootIds.length === 0) return [];
  const follows = await db
    .select({ rootId: threadFollowers.rootMessageId, muted: threadFollowers.muted })
    .from(threadFollowers)
    .where(
      and(
        eq(threadFollowers.familyId, member.familyId),
        eq(threadFollowers.userId, member.id),
        inArray(threadFollowers.rootMessageId, [...rootIds]),
      ),
    )
    .orderBy(threadFollowers.rootMessageId);
  if (follows.length === 0) return [];

  const counts = await db
    .select({ rootId: messages.parentMessageId, count: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(threadFollowers, followerJoin(member))
    .innerJoin(conversationMembers, membershipJoin(member))
    .where(
      and(
        unreadReplyFilter(member),
        inArray(
          messages.parentMessageId,
          follows.map((f) => f.rootId),
        ),
      ),
    )
    .groupBy(messages.parentMessageId);

  return follows.map((follow) => ({
    rootId: follow.rootId,
    muted: follow.muted,
    unreadCount: counts.find((c) => c.rootId === follow.rootId)?.count ?? 0,
  }));
}

/**
 * Unread replies in followed, unmuted threads, per conversation, for the
 * conversation list's unread badge.
 *
 * @returns Map from conversation id to its unread reply count; conversations
 *   with none are absent.
 */
export async function unreadRepliesByConversation(
  db: DbOrTx,
  member: { id: string; familyId: string },
  conversationIds: readonly string[],
): Promise<Map<string, number>> {
  if (conversationIds.length === 0) return new Map();
  const rows = await db
    .select({ conversationId: messages.conversationId, count: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(threadFollowers, followerJoin(member))
    .innerJoin(conversationMembers, membershipJoin(member))
    .where(and(unreadReplyFilter(member), inArray(messages.conversationId, [...conversationIds])))
    .groupBy(messages.conversationId);
  return new Map(rows.map((row) => [row.conversationId, row.count]));
}

/**
 * Join from a reply to the member's follower row for its thread. Muted
 * threads have no match, so they add nothing to unread counts.
 */
function followerJoin(member: { id: string }): SQL {
  return and(
    eq(threadFollowers.rootMessageId, messages.parentMessageId),
    eq(threadFollowers.userId, member.id),
    eq(threadFollowers.muted, false),
  )!;
}

/** Join from a reply to the member's CURRENT membership of its conversation. */
function membershipJoin(member: { id: string }): SQL {
  return and(
    eq(conversationMembers.conversationId, messages.conversationId),
    eq(conversationMembers.userId, member.id),
    isNull(conversationMembers.leftAt),
  )!;
}

/**
 * The "unread reply" conditions of the module comment, for a query over
 * `messages` joined with {@link followerJoin} and {@link membershipJoin}.
 */
function unreadReplyFilter(member: { id: string; familyId: string }): SQL {
  return and(
    eq(messages.familyId, member.familyId),
    eq(threadFollowers.familyId, member.familyId),
    eq(messages.status, "visible"),
    sql`${messages.senderUserId} IS DISTINCT FROM ${member.id}`,
    sql`${messages.createdAt} >= ${threadFollowers.createdAt}`,
    sql`${messages.createdAt} >= ${conversationMembers.joinedAt}`,
    sql`(${threadFollowers.lastReadReplyId} IS NULL OR ${messages.id} > ${threadFollowers.lastReadReplyId})`,
  )!;
}
