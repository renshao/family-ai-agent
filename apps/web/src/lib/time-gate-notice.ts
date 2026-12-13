/**
 * Recognizes the server's time-gate notices (posted as system messages by
 * the agent loop, texts defined in `apps/server/src/policy/time-gate.ts`), so
 * the chat can offer "Ask a parent for more time" right under them.
 *
 * Only quiet hours and the daily turn limit are matched. The hidden cost cap
 * ("I need a rest…") is deliberately not: grants never raise it, so asking
 * would only lead to a useless approval.
 */
import type { ChatMessage } from "@family-ai/shared";

/** What a time-gate notice says ran out. */
export type TimeGateNoticeKind = "quiet_hours" | "daily_limit";

/** Start of the quiet-hours notice. Keep in step with `quietHoursMessage` on the server. */
const QUIET_PREFIX = "It's quiet time until";

/** Start of the daily-limit notice. Keep in step with `checkTimeGate` step 2 on the server. */
const LIMIT_PREFIX = "You've used all your turns for today";

/** Which time-gate notice `message` is, or null if it isn't one. */
export function timeGateNoticeKind(message: ChatMessage): TimeGateNoticeKind | null {
  if (message.senderKind !== "system" || message.body === null) return null;
  if (message.body.startsWith(QUIET_PREFIX)) return "quiet_hours";
  if (message.body.startsWith(LIMIT_PREFIX)) return "daily_limit";
  return null;
}
