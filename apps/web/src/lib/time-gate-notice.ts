/**
 * Recognizes the server's time-gate notices (posted as system messages by
 * the agent loop; their opening words live in `@family-ai/shared` notices.ts), so
 * the chat can offer "Ask a parent for more time" right under them.
 *
 * Only quiet hours and the daily turn limit are matched. The hidden cost cap
 * ("I need a rest…") is deliberately not: grants never raise it, so asking
 * would only lead to a useless approval.
 */
import { timeGateNoticeKindOf, type ChatMessage } from "@family-ai/shared";

/** What a time-gate notice says ran out. */
export type TimeGateNoticeKind = "quiet_hours" | "daily_limit";

/** Which time-gate notice `message` is, or null if it isn't one. The prefixes are shared with the server. */
export function timeGateNoticeKind(message: ChatMessage): TimeGateNoticeKind | null {
  if (message.senderKind !== "system" || message.body === null) return null;
  return timeGateNoticeKindOf(message.body);
}
