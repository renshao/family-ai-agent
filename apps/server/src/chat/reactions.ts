/**
 * Emoji reactions on messages (PLAN.md §11): adding, removing and loading
 * them.
 *
 * Who may react, and to what:
 * - only a CURRENT member of the conversation (as for posting), in their own
 *   family;
 * - only on a `visible` message. Pending, blocked and deleted messages are
 *   placeholders to clients, and reacting to them would leak that they exist
 *   in a way that matters (e.g. drawing attention to a withheld message);
 * - only with an emoji from the curated `REACTION_EMOJI` allowlist. The
 *   database deliberately doesn't check the allowlist (so it can become a
 *   per-family setting), which makes this service the enforcing layer.
 *
 * Reactions don't send push notifications and never reach the agent.
 */
import { ReactionKey, type MessageReaction } from "@family-ai/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { messageReactions, messages } from "../db/schema/index.ts";
import { requireMembership } from "./conversations.ts";
import { ChatError, notFound } from "./errors.ts";
import type { ChatServices } from "./services.ts";
import type { Actor } from "./types.ts";

/** Which message a reaction change targets. Ids come from the route; the service checks them. */
export type ReactionTarget = {
  /** Conversation the message must be in. */
  conversationId: string;
  /** The message reacted to. */
  messageId: string;
};

/**
 * Adds the actor's reaction to a message. Adding a reaction they already
 * have changes nothing (no error, no event), so a double tap is harmless.
 *
 * Steps:
 * 1. Re-validate the key against the allowlist. Routes already parse it,
 *    but the database won't catch a bad emoji, so the service refuses too.
 * 2. Require current membership, family-scoped (a non-member gets
 *    `not_found`, so they can't probe for conversations).
 * 3. In a transaction, share-lock the message and require it to be visible.
 *    The lock makes a concurrent hide wait, so a reaction can't slip onto a
 *    message in the instant it is removed.
 * 4. Insert with ON CONFLICT DO NOTHING (the unique index makes it idempotent).
 *
 * After commit, if a row was added: publish `reaction.changed` with the full
 * list to the conversation's current members (best effort).
 *
 * @returns The message's reactions after the change.
 * @throws ChatError `invalid_request` for an emoji outside the allowlist or a
 *   message that isn't visible; `not_found` if the actor isn't a current
 *   member or the message isn't in this conversation and family.
 */
export async function addReaction(
  chat: ChatServices,
  actor: Actor,
  target: ReactionTarget,
  key: ReactionKey,
): Promise<MessageReaction[]> {
  const emoji = allowedEmoji(key);
  await requireMembership(chat.db, actor, target.conversationId);

  const added = await chat.db.transaction(async (tx) => {
    const message = await lockMessage(tx, actor.familyId, target);
    if (message.status !== "visible") {
      throw new ChatError("invalid_request", "You can only react to messages that are showing.");
    }
    const rows = await tx
      .insert(messageReactions)
      .values({ familyId: actor.familyId, messageId: message.id, userId: actor.id, kind: "unicode", emoji })
      .onConflictDoNothing()
      .returning({ id: messageReactions.id });
    return rows.length > 0;
  });

  const reactions = await reactionsOf(chat.db, actor.familyId, target.messageId);
  if (added) await publishReactions(chat, target, reactions);
  return reactions;
}

/**
 * Removes the actor's reaction from a message. Removing one they don't have
 * changes nothing. Members can only ever remove their own reactions.
 *
 * Works on a message of any status, so nobody is stuck with a reaction on a
 * message that was hidden afterwards; the event is only published while the
 * message is visible, because clients never see reactions on placeholders.
 *
 * @returns The message's reactions after the change (as stored, whatever
 *   the message's status; callers send them only for visible messages).
 * @throws ChatError as {@link addReaction}, except that the message may have
 *   any status.
 */
export async function removeReaction(
  chat: ChatServices,
  actor: Actor,
  target: ReactionTarget,
  key: ReactionKey,
): Promise<MessageReaction[]> {
  const emoji = allowedEmoji(key);
  await requireMembership(chat.db, actor, target.conversationId);

  const { removed, visible } = await chat.db.transaction(async (tx) => {
    const message = await lockMessage(tx, actor.familyId, target);
    const rows = await tx
      .delete(messageReactions)
      .where(
        and(
          eq(messageReactions.familyId, actor.familyId),
          eq(messageReactions.messageId, message.id),
          eq(messageReactions.userId, actor.id),
          eq(messageReactions.kind, "unicode"),
          eq(messageReactions.emoji, emoji),
        ),
      )
      .returning({ id: messageReactions.id });
    return { removed: rows.length > 0, visible: message.status === "visible" };
  });

  const reactions = await reactionsOf(chat.db, actor.familyId, target.messageId);
  if (removed && visible) await publishReactions(chat, target, reactions);
  return reactions;
}

/**
 * Loads the reactions of several messages, grouped per reaction.
 *
 * Order: reactions by when each was first added, and within one reaction its
 * members by when they added it (Slack's order).
 *
 * @param familyId Family of the messages; rows of any other family are ignored.
 * @returns Map from message id to its reactions. Messages without reactions
 *   are absent from the map.
 */
export async function loadReactions(
  db: DbOrTx,
  familyId: string,
  messageIds: readonly string[],
): Promise<Map<string, MessageReaction[]>> {
  const result = new Map<string, MessageReaction[]>();
  if (messageIds.length === 0) return result;
  const rows = await db
    .select({
      messageId: messageReactions.messageId,
      userId: messageReactions.userId,
      kind: messageReactions.kind,
      emoji: messageReactions.emoji,
    })
    .from(messageReactions)
    .where(and(eq(messageReactions.familyId, familyId), inArray(messageReactions.messageId, [...messageIds])))
    // UUIDv7 ids are time-ordered, so this is "oldest reaction first".
    .orderBy(asc(messageReactions.id));

  for (const row of rows) {
    // Only `unicode` exists today; when `custom` is added it gets its own key here.
    if (row.kind !== "unicode" || row.emoji === null) continue;
    const list = result.get(row.messageId) ?? [];
    const existing = list.find((reaction) => reaction.key.emoji === row.emoji);
    if (existing) existing.userIds.push(row.userId);
    else list.push({ key: { kind: "unicode", emoji: row.emoji as ReactionKey["emoji"] }, userIds: [row.userId] });
    result.set(row.messageId, list);
  }
  return result;
}

/** The reactions of one message (see {@link loadReactions}). */
async function reactionsOf(db: DbOrTx, familyId: string, messageId: string): Promise<MessageReaction[]> {
  return (await loadReactions(db, familyId, [messageId])).get(messageId) ?? [];
}

/**
 * The key's emoji, after checking it against the allowlist again.
 *
 * @throws ChatError `invalid_request` if the key isn't an allowed reaction.
 */
function allowedEmoji(key: ReactionKey): string {
  const parsed = ReactionKey.safeParse(key);
  if (!parsed.success) throw new ChatError("invalid_request", "That reaction isn't available.");
  return parsed.data.emoji;
}

/**
 * Share-locks the target message, scoped to the family AND the conversation
 * (so a message id from another conversation the actor belongs to can't be
 * reached through this one).
 *
 * @throws ChatError `not_found` if there is no such message.
 */
async function lockMessage(tx: DbOrTx, familyId: string, target: ReactionTarget) {
  const [message] = await tx
    .select({ id: messages.id, status: messages.status })
    .from(messages)
    .where(
      and(
        eq(messages.id, target.messageId),
        eq(messages.conversationId, target.conversationId),
        eq(messages.familyId, familyId),
      ),
    )
    .for("share")
    .limit(1);
  if (!message) throw notFound("Message");
  return message;
}

/** Publishes `reaction.changed`, logging instead of throwing: the change is already saved. */
async function publishReactions(chat: ChatServices, target: ReactionTarget, reactions: MessageReaction[]) {
  try {
    await chat.realtime.publishToConversation(target.conversationId, {
      type: "reaction.changed",
      conversationId: target.conversationId,
      messageId: target.messageId,
      reactions,
    });
  } catch (error) {
    console.error(`Realtime publish to ${target.conversationId} failed.`, error);
  }
}
