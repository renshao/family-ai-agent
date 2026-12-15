/**
 * Row types used across the chat services, the push notifier and (from build
 * step 2) the agent loop.
 */
import type { Mention, MessageAttachment, MessageReaction, ThreadSummary } from "@family-ai/shared";
import type { conversationMembers, conversations, messages } from "../db/schema/index.ts";

/** A `conversations` row. */
export type ConversationRow = typeof conversations.$inferSelect;

/** A `conversation_members` row. */
export type MembershipRow = typeof conversationMembers.$inferSelect;

/** A `messages` row. */
export type MessageRow = typeof messages.$inferSelect;

/**
 * A stored message with its resolved mentions (from `message_mentions`).
 * This is the server-side shape, body included whatever the status; convert
 * with `toChatMessage()` before sending it to any client.
 */
export type StoredMessage = MessageRow & {
  /** Distinct members and agents mentioned in `body`, in order of first appearance. */
  mentions: Mention[];
  /**
   * Attachments clients may see (moderated images), when loaded. Omitted
   * means none were loaded (e.g. a member's own new message, which can't
   * carry files yet). Dropped for non-visible messages by `toChatMessage()`.
   */
  attachments?: MessageAttachment[];
  /**
   * Reactions, when loaded (see `loadReactions()`). Omitted means none were
   * loaded, e.g. a message that was just posted. Dropped for non-visible
   * messages by `toChatMessage()`.
   */
  reactions?: MessageReaction[];
  /**
   * Summary of the reply thread under this message, when loaded (see
   * `loadThreadSummaries()`). Omitted or null means no visible replies.
   */
  thread?: ThreadSummary | null;
};

/** The acting member, as far as the chat services need to know. */
export type Actor = {
  /** The member's user id. */
  id: string;
  /** The member's family; every query is scoped by it. */
  familyId: string;
  /** The member's role (some actions, like removing others from a group, are parent-only). */
  role: "parent" | "teen" | "kid";
};
