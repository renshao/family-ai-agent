/**
 * Just enough iCalendar (RFC 5545) for the family calendar: reading the
 * events a CalDAV server returns, and writing one new event.
 *
 * Deliberately small. Reading handles line folding, escaped text, UTC times,
 * floating and TZID local times, and all-day dates. Recurrences are expanded
 * by the server (the CalDAV query asks for `expand`), so RRULE is ignored here.
 */
import type { CalendarEventPayload } from "@family-ai/shared";

/** An event read from the calendar. Text fields are untrusted (anyone with calendar access wrote them). */
export type CalendarEvent = {
  /** Event title (SUMMARY); "(no title)" when missing. */
  title: string;
  /** Start: an ISO instant for timed UTC events, or local "YYYY-MM-DD[THH:MM]" with `timezone`. */
  start: CalendarTime;
  /** End, same forms as `start`; null when the event has none. */
  end: CalendarTime | null;
  /** Whether it is an all-day event. */
  allDay: boolean;
  /** Place (LOCATION), if any. */
  location: string | null;
};

/** A start or end time as stored in the calendar. */
export type CalendarTime =
  | {
      /** An exact instant (the value was in UTC). */
      kind: "instant";
      /** The instant. */
      at: Date;
    }
  | {
      /** A local wall-clock time or date. */
      kind: "local";
      /** "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM". */
      value: string;
      /** The TZID it is in, or null for floating times and dates. */
      timezone: string | null;
    };

/** Joins folded lines (a line starting with a space or tab continues the previous one). */
function unfold(ics: string): string[] {
  return ics.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

/** Unescapes an iCalendar TEXT value. */
function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_whole, char: string) => (char === "n" || char === "N" ? "\n" : char));
}

/** Escapes text for an iCalendar TEXT value. */
function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** One content line: name, parameters and value. */
type Property = { name: string; params: Record<string, string>; value: string };

/** Parses `NAME;PARAM=x;PARAM2=y:value`. */
function parseProperty(line: string): Property | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const [name = "", ...paramParts] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const part of paramParts) {
    const eq = part.indexOf("=");
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

/** Reads a DTSTART/DTEND property. */
function parseTime(property: Property): { time: CalendarTime; allDay: boolean } | null {
  const value = property.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date || property.params.VALUE === "DATE") {
    if (!date) return null;
    return { time: { kind: "local", value: `${date[1]}-${date[2]}-${date[3]}`, timezone: null }, allDay: true };
  }
  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!dateTime) return null;
  const [, y, mo, d, h, mi, s, utc] = dateTime;
  if (utc) return { time: { kind: "instant", at: new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`) }, allDay: false };
  return {
    time: { kind: "local", value: `${y}-${mo}-${d}T${h}:${mi}`, timezone: property.params.TZID ?? null },
    allDay: false,
  };
}

/**
 * Extracts the events from one or more iCalendar documents.
 *
 * @returns Events in document order; malformed events (no start) are skipped.
 */
export function parseEvents(ics: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  let current: Partial<CalendarEvent> | null = null;
  let nested = 0;
  for (const line of unfold(ics)) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      current = {};
      nested = 0;
      continue;
    }
    if (!current) continue;
    // Skip nested components such as VALARM: their DESCRIPTION or TRIGGER
    // lines are not the event's.
    if (upper.startsWith("BEGIN:")) {
      nested += 1;
      continue;
    }
    if (upper.startsWith("END:") && upper !== "END:VEVENT") {
      nested -= 1;
      continue;
    }
    if (nested > 0) continue;
    if (upper === "END:VEVENT") {
      if (current.start) {
        events.push({
          title: current.title ?? "(no title)",
          start: current.start,
          end: current.end ?? null,
          allDay: current.allDay ?? false,
          location: current.location ?? null,
        });
      }
      current = null;
      continue;
    }
    const property = parseProperty(line);
    if (!property) continue;
    if (property.name === "SUMMARY") current.title = unescapeText(property.value);
    else if (property.name === "LOCATION") current.location = unescapeText(property.value);
    else if (property.name === "DTSTART") {
      const parsed = parseTime(property);
      if (parsed) {
        current.start = parsed.time;
        current.allDay = parsed.allDay;
      }
    } else if (property.name === "DTEND") {
      const parsed = parseTime(property);
      if (parsed) current.end = parsed.time;
    }
  }
  return events;
}

/** Formats an instant as an iCalendar UTC date-time, e.g. 20261220T180000Z. */
function utcStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The local date part of an ISO date-time with offset, as YYYYMMDD. */
function localDateStamp(iso: string): string {
  return iso.slice(0, 10).replace(/-/g, "");
}

/** Folds a content line at 75 characters, per RFC 5545 §3.1. */
function fold(line: string): string {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 75) {
    parts.push(rest.slice(0, 75));
    rest = ` ${rest.slice(75)}`;
  }
  parts.push(rest);
  return parts.join("\r\n");
}

/**
 * Builds a one-event iCalendar document.
 *
 * @param event The event (already validated as a `CalendarEventPayload`).
 * @param uid Unique id for the event. Callers derive it from something
 *   stable (the approval id), so retrying a write replaces the same event
 *   instead of creating a duplicate.
 * @param now DTSTAMP.
 */
export function buildEventIcs(event: CalendarEventPayload, uid: string, now: Date): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Family AI//Calendar tool//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(now)}`,
    ...(event.allDay
      ? [`DTSTART;VALUE=DATE:${localDateStamp(event.start)}`, `DTEND;VALUE=DATE:${localDateStamp(event.end)}`]
      : [`DTSTART:${utcStamp(new Date(event.start))}`, `DTEND:${utcStamp(new Date(event.end))}`]),
    `SUMMARY:${escapeText(event.title)}`,
    ...(event.location ? [`LOCATION:${escapeText(event.location)}`] : []),
    ...(event.notes ? [`DESCRIPTION:${escapeText(event.notes)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
