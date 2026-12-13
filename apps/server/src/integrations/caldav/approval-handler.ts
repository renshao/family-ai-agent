/**
 * What happens when a parent approves a `calendar_event` request: the
 * proposed event is written to the family calendar.
 *
 * Wire it into the approvals service with
 * `createApp({ approvalHandlers: { calendar_event: createCalendarApprovalHandler(toolServices) } })`.
 */
import { CalendarEventPayload } from "@family-ai/shared";
import type { ApprovalHandler } from "../../approvals/handlers.ts";
import type { CalendarClientFactory } from "./client.ts";
import { loadFamilyCalendar } from "./settings.ts";
import type { SecretBox } from "../secret-box.ts";

/**
 * Event id used for an approved proposal. Derived from the approval id, so
 * if the approval transaction is retried after the calendar write already
 * succeeded, the same event is replaced instead of duplicated.
 */
export function approvalEventUid(approvalId: string): string {
  return `family-ai-approval-${approvalId}`;
}

/**
 * Builds the `calendar_event` approval handler.
 *
 * Runs inside the approval's transaction: if the calendar isn't set up or
 * the server refuses the event, it throws, the approval stays `pending`, and
 * the parent sees the message.
 *
 * @param deps The encryption box (null when integrations are unavailable) and the CalDAV client factory.
 */
export function createCalendarApprovalHandler(deps: {
  secretBox: SecretBox | null;
  calendarClients: CalendarClientFactory;
}): ApprovalHandler {
  return async (tx, approval) => {
    // The service validated the payload already; parse again so this handler
    // never writes anything that isn't a well-formed event.
    const event = CalendarEventPayload.parse(approval.payload);
    // Family scoping: the calendar is loaded for the approval's own family.
    const calendar = await loadFamilyCalendar(tx, deps, approval.familyId);
    if (!calendar) throw new Error("The family calendar isn't set up, so the event can't be added.");
    try {
      await calendar.client.createEvent(calendar.calendarUrl, event, approvalEventUid(approval.id));
    } catch (error) {
      console.error(`[calendar] approved event ${approval.id} could not be written`, error);
      throw new Error("The calendar server couldn't add the event. Please try again later.");
    }
  };
}
