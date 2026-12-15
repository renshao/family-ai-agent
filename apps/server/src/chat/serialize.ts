/**
 * Converts stored messages into the shape sent to clients.
 *
 * This is the one place that enforces "clients only see bodies of visible
 * messages": every message leaving the server over HTTP or WebSocket passes
 * through {@link toChatMessage}.
 */
import type { ChatMessage } from "@family-ai/shared";
import type { StoredMessage } from "./types.ts";

/**
 * Builds the client view of a message.
 *
 * Pending (awaiting moderation), blocked (withheld by moderation) and deleted
 * (hidden by the author) messages become placeholders: status only, with no
 * body, mentions, attachments or reactions, so nothing unchecked or hidden can
 * reach a screen. Reactions are kept in the database for a hidden message,
 * but never sent.
 */
export function toChatMessage(message: StoredMessage): ChatMessage {
  const visible = message.status === "visible";
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderKind: message.senderKind,
    senderUserId: message.senderUserId,
    turnId: message.turnId,
    status: message.status,
    body: visible ? message.body : null,
    mentions: visible ? message.mentions : [],
    attachments: visible ? (message.attachments ?? []) : [],
    reactions: visible ? (message.reactions ?? []) : [],
    createdAt: message.createdAt.toISOString(),
    editedAt: message.editedAt?.toISOString() ?? null,
  };
}
