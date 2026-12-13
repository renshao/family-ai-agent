/**
 * The family calendar over CalDAV (iCloud by default), behind a small
 * interface so tests use a fake and never touch the network.
 *
 * Settings are stored encrypted in `integrations` (kind `caldav`); see
 * `settings.ts` for loading them. This file only talks to the server.
 */
import type { CalDavCalendar, CalendarEventPayload } from "@family-ai/shared";
import { DAVClient } from "tsdav";
import { buildEventIcs, parseEvents, type CalendarEvent } from "./ics.ts";

/** What the client needs to connect. */
export type CalDavCredentials = {
  /** CalDAV server root (https). */
  serverUrl: string;
  /** Account user name (Apple Account email for iCloud). */
  username: string;
  /** App-specific password. Kept in memory only for the call. */
  password: string;
};

/** Talks to one CalDAV account. Every method may throw on network or auth errors. */
export type CalendarClient = {
  /** Lists the account's calendars that hold events. */
  listCalendars(): Promise<CalDavCalendar[]>;
  /**
   * Lists events overlapping `[start, end)` in one calendar, recurrences
   * expanded by the server.
   */
  listEvents(calendarUrl: string, range: { start: Date; end: Date }): Promise<CalendarEvent[]>;
  /**
   * Creates (or, for the same `uid`, replaces) an event.
   *
   * @param uid Stable event id; the object is stored as `<uid>.ics`.
   */
  createEvent(calendarUrl: string, event: CalendarEventPayload, uid: string): Promise<void>;
};

/** Builds a client for a set of credentials. Injected, so tests pass a fake. */
export type CalendarClientFactory = (credentials: CalDavCredentials) => CalendarClient;

/** Longest a CalDAV request may take, in ms. iCloud usually answers within a second or two. */
export const CALDAV_TIMEOUT_MS = 15_000;

/** Display name of a calendar collection, which tsdav may return as a string or an XML node. */
function displayName(value: unknown, url: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && "_cdata" in value && typeof value._cdata === "string") return value._cdata;
  return decodeURIComponent(url.replace(/\/+$/, "").split("/").pop() ?? "Calendar");
}

/**
 * The real client, built on `tsdav`. Each call logs in afresh (one PROPFIND
 * round trip for discovery): the agent uses the calendar a few times a day,
 * so caching sessions isn't worth holding credentials longer.
 */
export const tsdavCalendarClientFactory: CalendarClientFactory = (credentials) => {
  const connect = async () => {
    const client = new DAVClient({
      serverUrl: credentials.serverUrl,
      credentials: { username: credentials.username, password: credentials.password },
      authMethod: "Basic",
      defaultAccountType: "caldav",
      fetchOptions: { signal: AbortSignal.timeout(CALDAV_TIMEOUT_MS) },
    });
    await client.login();
    return client;
  };
  return {
    async listCalendars() {
      const client = await connect();
      const calendars = await client.fetchCalendars();
      return calendars
        .filter((calendar) => !calendar.components || calendar.components.includes("VEVENT"))
        .map((calendar) => ({ url: calendar.url, name: displayName(calendar.displayName, calendar.url) }));
    },
    async listEvents(calendarUrl, range) {
      const client = await connect();
      const objects = await client.fetchCalendarObjects({
        calendar: { url: calendarUrl },
        timeRange: { start: range.start.toISOString(), end: range.end.toISOString() },
        expand: true,
      });
      return objects.flatMap((object) => (typeof object.data === "string" ? parseEvents(object.data) : []));
    },
    async createEvent(calendarUrl, event, uid) {
      const client = await connect();
      const response = await client.createCalendarObject({
        calendar: { url: calendarUrl },
        filename: `${uid}.ics`,
        iCalString: buildEventIcs(event, uid, new Date()),
      });
      if (!response.ok) throw new Error(`The calendar server refused the event (HTTP ${response.status}).`);
    },
  };
};
