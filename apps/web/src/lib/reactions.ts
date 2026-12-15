/**
 * Pure helpers for emoji reactions (PLAN.md §11): comparing keys, applying
 * the member's own change optimistically, and skipping reaction kinds this
 * client doesn't know (a newer server may send custom emoji).
 */
import type { MessageReaction, ReactionKey } from "@family-ai/shared";

/** Reaction kinds this client can render. Others are skipped, never shown as broken. */
const KNOWN_KINDS: ReadonlySet<string> = new Set(["unicode"]);

/** Whether two reaction keys are the same reaction. */
export function sameReactionKey(a: ReactionKey, b: ReactionKey): boolean {
  return a.kind === b.kind && a.emoji === b.emoji;
}

/** The reactions this client can render, in the server's order. */
export function renderableReactions(reactions: readonly MessageReaction[]): MessageReaction[] {
  // `kind` is typed as "unicode" today, but the server may already send more.
  return reactions.filter((reaction) => KNOWN_KINDS.has((reaction.key as { kind: string }).kind));
}

/** Whether `userId` added this reaction to the message. */
export function hasReacted(reactions: readonly MessageReaction[], key: ReactionKey, userId: string): boolean {
  return reactions.some((reaction) => sameReactionKey(reaction.key, key) && reaction.userIds.includes(userId));
}

/**
 * The reactions with `userId` added to `key`: appended to an existing
 * reaction, or as a new one at the end (the server orders by first use).
 */
export function addMyReaction(reactions: readonly MessageReaction[], key: ReactionKey, userId: string): MessageReaction[] {
  if (hasReacted(reactions, key, userId)) return [...reactions];
  const existing = reactions.find((reaction) => sameReactionKey(reaction.key, key));
  if (!existing) return [...reactions, { key, userIds: [userId] }];
  return reactions.map((reaction) => (reaction === existing ? { ...reaction, userIds: [...reaction.userIds, userId] } : reaction));
}

/** The reactions with `userId` removed from `key`; a reaction nobody has left disappears. */
export function removeMyReaction(reactions: readonly MessageReaction[], key: ReactionKey, userId: string): MessageReaction[] {
  return reactions
    .map((reaction) =>
      sameReactionKey(reaction.key, key) ? { ...reaction, userIds: reaction.userIds.filter((id) => id !== userId) } : reaction,
    )
    .filter((reaction) => reaction.userIds.length > 0);
}
