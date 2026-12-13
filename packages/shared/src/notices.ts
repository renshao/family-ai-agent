/**
 * The opening words of the agent's time-gate notices (PLAN.md §7: "it's
 * bedtime / out of turns"). The server builds the notices from these and the
 * web app recognizes them by them, to offer "Ask a parent for more time"
 * under the notice. Keeping both in one place means they can't drift apart.
 */

/** Start of the quiet-hours notice, e.g. "It's quiet time until 7:00 am — see you in the morning!". */
export const QUIET_HOURS_NOTICE_PREFIX = "It's quiet time until";

/** Start of the daily turn-limit notice. */
export const DAILY_LIMIT_NOTICE_PREFIX = "You've used all your turns for today";

/** Which time-gate notice a system message body is, if any. The hidden cost-cap notice is deliberately not one: grants can't raise it. */
export function timeGateNoticeKindOf(body: string): "quiet_hours" | "daily_limit" | null {
  if (body.startsWith(QUIET_HOURS_NOTICE_PREFIX)) return "quiet_hours";
  if (body.startsWith(DAILY_LIMIT_NOTICE_PREFIX)) return "daily_limit";
  return null;
}
