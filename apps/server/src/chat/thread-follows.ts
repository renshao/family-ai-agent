/**
 * What a member can do about a thread they're in (PLAN.md §11): mark its
 * replies read, and mute or unmute it.
 *
 * Access rule, as everywhere in chat: the member must be a CURRENT member of
 * the conversation, in their own family, and the thread must belong to that
 * conversation. Anything else is `not_found`, so nobody can probe for
 * threads elsewhere.
 */
import type { ThreadFollow } from "@family-ai/shared";
import { and, eq, isNull } from "drizzle-orm";
import { messages, threadFollowers } from "../db/schema/index.ts";
import { requireMembership } from "./conversations.ts";
import { notFound } from "./errors.ts";
import type { ChatServices } from "./services.ts";
import { loadThreadFollows, moveThreadReadMarker } from "./threads.ts";
import type { Actor } from "./types.ts";

/** Which thread an action targets. Ids come from the route; the service checks them. */
export type ThreadTarget = {
  /** Conversation the thread must be in. */
  conversationId: string;
  /** The thread's root message. */
  rootId: string;
};

/**
 * Moves the actor's read marker in a thread forward to `messageId` and tells
 * their other devices (`thread.read`, sent to the actor only). Never moves
 * it backwards. A member who doesn't follow the thread has no marker, so
 * this is then a no-op: reading a thread doesn't make you follow it.
 *
 * @throws ChatError `not_found` unless the actor is a current member and
 *   `messageId` is a reply in this thread, conversation and family.
 */
export async function markThreadRead(
  chat: ChatServices,
  actor: Actor,
  target: ThreadTarget,
  messageId: string,
): Promise<void> {
  await requireMembership(chat.db, actor, target.conversationId);
  const [reply] = await chat.db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.parentMessageId, target.rootId),
        eq(messages.conversationId, target.conversationId),
        eq(messages.familyId, actor.familyId),
      ),
    )
    .limit(1);
  if (!reply) throw notFound("Message");

  const moved = await moveThreadReadMarker(chat.db, {
    familyId: actor.familyId,
    rootId: target.rootId,
    userId: actor.id,
    messageId: reply.id,
  });
  if (!moved) return;
  // Per-member state: only the actor's own devices hear about it.
  chat.realtime.publishToUser(actor.id, {
    type: "thread.read",
    conversationId: target.conversationId,
    rootId: target.rootId,
    messageId: reply.id,
  });
}

/**
 * Mutes or unmutes a thread for the actor. Muting a thread they don't follow
 * yet creates a muted follower row, which also keeps later replies and
 * @mentions from making them follow it.
 *
 * Works whatever the root's status: a removed root keeps its thread, and
 * members can still silence it.
 *
 * @returns The actor's follow state for the thread afterwards.
 * @throws ChatError `not_found` unless the actor is a current member and
 *   `rootId` is a top-level message of this conversation in their family.
 */
export async function setThreadMuted(
  chat: ChatServices,
  actor: Actor,
  target: ThreadTarget,
  muted: boolean,
): Promise<ThreadFollow> {
  await requireMembership(chat.db, actor, target.conversationId);
  const [root] = await chat.db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, target.rootId),
        eq(messages.conversationId, target.conversationId),
        eq(messages.familyId, actor.familyId),
        isNull(messages.parentMessageId),
      ),
    )
    .limit(1);
  if (!root) throw notFound("Thread");

  await chat.db
    .insert(threadFollowers)
    .values({ rootMessageId: root.id, userId: actor.id, familyId: actor.familyId, muted })
    .onConflictDoUpdate({ target: [threadFollowers.rootMessageId, threadFollowers.userId], set: { muted } });

  const [follow] = await loadThreadFollows(chat.db, actor, [root.id]);
  if (!follow) throw new Error("Follower row missing right after upsert.");
  return follow;
}
