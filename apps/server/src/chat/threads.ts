/**
 * Reply threads (PLAN.md §11): validating a thread root, computing the
 * summary a root shows in the main timeline, and announcing summary changes.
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
 * Posting and listing replies live in `messages.ts` with the other message
 * reads and writes; this module has no dependency on it.
 */
import type { ThreadSummary } from "@family-ai/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { messages } from "../db/schema/index.ts";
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
export async function lockThreadRoot(tx: DbOrTx, target: ThreadRootTarget): Promise<void> {
  const [root] = await tx
    .select({ parentMessageId: messages.parentMessageId, senderKind: messages.senderKind, status: messages.status })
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
