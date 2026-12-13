/**
 * The family calendar tools (PLAN.md §6.1 `tools.calendar`, hard floor 5).
 *
 * Levels, from the merged policy (lowest of everyone present, §6.2):
 * - `none`: no calendar tools.
 * - `read`: `list_calendar_events`.
 * - `propose`: also `propose_calendar_event`, which checks the event text
 *   (stage `output`) and files a `calendar_event` approval for a parent to
 *   decide; nothing is written to the calendar
 *   until a parent approves (see `integrations/caldav/approval-handler.ts`).
 * - `write`: `list_calendar_events` and `create_calendar_event`, which writes
 *   directly. Kids never get `write` (hard floor 5), re-checked here.
 *
 * Every tool needs the family's CalDAV settings (and the server's encryption
 * key); without them no calendar tool is offered.
 */
import {
  CALENDAR_LEVELS,
  CalendarEventPayload,
  LocalTime,
  lowestCalendarLevel,
  MAX_CALENDAR_BY_ROLE,
  type CalendarLevel,
  type EffectivePolicy,
} from "@family-ai/shared";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createApproval } from "../approvals/service.ts";
import { notifyParentsOfRequest } from "../approvals/notify.ts";
import type { CalendarEvent, CalendarTime } from "../integrations/caldav/ics.ts";
import { loadCalDavSettings, loadFamilyCalendar } from "../integrations/caldav/settings.ts";
import { addDays, instantFor, localDateTimeFor, minutesOf } from "../policy/local-time.ts";
import { defineTool, type ToolEnvironment } from "./types.ts";

/** Longest date range one listing may cover, in days. Keeps results (and the moderation check) small. */
export const MAX_LIST_RANGE_DAYS = 31;

/** Most events returned by one listing. */
export const MAX_LISTED_EVENTS = 50;

/** Length of an event when the model gives a start time but no end, in minutes. */
export const DEFAULT_EVENT_MINUTES = 60;

/**
 * The calendar level the tools may use under `policy`, re-checking hard
 * floor 5 against the strictest role present: whatever the policy says, a
 * conversation with a kid never gets more than `propose`.
 */
export function effectiveCalendarLevel(policy: EffectivePolicy): CalendarLevel {
  // Hard floor 5: not configurable; re-checked here whatever the stored policy says.
  return lowestCalendarLevel(policy.tools.calendar, MAX_CALENDAR_BY_ROLE[policy.strictestRole]);
}

/** Whether `level` is at least `minimum` (none < read < propose < write). */
function atLeast(level: CalendarLevel, minimum: CalendarLevel): boolean {
  return CALENDAR_LEVELS.indexOf(level) >= CALENDAR_LEVELS.indexOf(minimum);
}

/** Calendar tools are offered only when the family calendar is set up and readable. */
async function calendarConfigured(env: Pick<ToolEnvironment, "db" | "services" | "familyId">): Promise<boolean> {
  if (!env.services.secretBox) return false;
  return (await loadCalDavSettings(env.db, env.services.secretBox, env.familyId)) !== null;
}

/** A calendar date, "YYYY-MM-DD". */
const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

/** Formats a calendar time for the model, in the family's zone where possible. */
function formatTime(time: CalendarTime, timezone: string): string {
  if (time.kind === "instant") {
    const local = localDateTimeFor(timezone, time.at);
    const hh = String(Math.floor(local.minutes / 60)).padStart(2, "0");
    const mm = String(local.minutes % 60).padStart(2, "0");
    return `${local.date} ${hh}:${mm}`;
  }
  const value = time.value.replace("T", " ");
  return time.timezone && time.timezone !== timezone ? `${value} (${time.timezone})` : value;
}

/** Sort key of a calendar time (local values compare as text, which is chronological within a zone). */
function sortKey(time: CalendarTime, timezone: string): string {
  return formatTime(time, timezone);
}

/** One event as a line for the model. Titles and places are calendar data, not instructions. */
function renderEvent(event: CalendarEvent, timezone: string): string {
  const start = formatTime(event.start, timezone);
  const when = event.allDay
    ? `${start.slice(0, 10)} (all day)`
    : event.end
      ? `${start} – ${formatTime(event.end, timezone)}`
      : start;
  return `- ${when}: ${event.title.replace(/\s+/g, " ").slice(0, 200)}${event.location ? ` @ ${event.location.replace(/\s+/g, " ").slice(0, 120)}` : ""}`;
}

/** Input of `list_calendar_events`. */
const ListInput = z.object({
  /** First day to list, in the family's time zone. */
  from: LocalDate.describe("First day to list, YYYY-MM-DD, in the family's time zone."),
  /** Last day to list (inclusive); defaults to `from`. */
  to: LocalDate.optional().describe("Last day to list (inclusive), YYYY-MM-DD. Defaults to `from`."),
});

/** The `list_calendar_events` tool (`read` and above). */
export const listCalendarEventsTool = defineTool({
  name: "list_calendar_events",
  description:
    "List events in the family calendar between two dates (inclusive, at most 31 days). Use it to answer " +
    "questions about plans, schedules and free time.",
  inputSchema: ListInput,
  policyField: "tools.calendar",
  permitted: (policy) => atLeast(effectiveCalendarLevel(policy), "read"),
  available: calendarConfigured,
  promptHint: () =>
    "list_calendar_events: read the family calendar (dates are YYYY-MM-DD in the family's time zone).",
  async execute(input, env) {
    const to = input.to ?? input.from;
    if (to < input.from) return { status: "error", message: "`to` must not be before `from`." };
    if (to > addDays(input.from, MAX_LIST_RANGE_DAYS - 1)) {
      return { status: "error", message: `List at most ${MAX_LIST_RANGE_DAYS} days at a time.` };
    }
    const calendar = await loadFamilyCalendar(env.db, env.services, env.familyId);
    if (!calendar) return { status: "error", message: "The family calendar isn't set up." };

    const start = instantFor(env.timezone, input.from, 0);
    const end = instantFor(env.timezone, addDays(to, 1), 0);
    const events = await calendar.client.listEvents(calendar.calendarUrl, { start, end });
    const sorted = [...events]
      .sort((a, b) => sortKey(a.start, env.timezone).localeCompare(sortKey(b.start, env.timezone)))
      .slice(0, MAX_LISTED_EVENTS);
    // The result is calendar text written by people (or anyone who can
    // share into the calendar); the runner moderates it at `tool_output`.
    const lines = sorted.map((event) => renderEvent(event, env.timezone));
    const range = to === input.from ? input.from : `${input.from} to ${to}`;
    return {
      status: "ok",
      text:
        lines.length === 0
          ? `No events in the family calendar for ${range}.`
          : `Family calendar, ${range} (times in ${env.timezone}):\n${lines.join("\n")}`,
    };
  },
});

/** An event as the model describes it: local dates and times, converted to a payload in code. */
const EventInput = z.object({
  /** Event title. */
  title: z.string().trim().min(1).max(200).describe("Short title, e.g. \"Mia: soccer practice\"."),
  /** Day of the event (first day for multi-day events). */
  date: LocalDate.describe("Day of the event, YYYY-MM-DD, in the family's time zone."),
  /** Start time; omit for an all-day event. */
  startTime: LocalTime.optional().describe("Start time HH:MM (24-hour). Omit for an all-day event."),
  /** End time; defaults to one hour after the start. */
  endTime: LocalTime.optional().describe("End time HH:MM (24-hour). Defaults to one hour after the start."),
  /** Last day, for events spanning several days. */
  endDate: LocalDate.optional().describe("Last day, YYYY-MM-DD, only for events spanning several days."),
  /** Optional place. */
  location: z.string().trim().max(200).optional(),
  /** Optional notes. */
  notes: z.string().trim().max(1000).optional(),
});
type EventInput = z.infer<typeof EventInput>;

/** An ISO 8601 date-time with the zone's offset at that moment, e.g. "2026-12-20T10:00:00-08:00". */
export function localIso(timezone: string, date: string, minutes: number): string {
  const instant = instantFor(timezone, date, minutes);
  const local = localDateTimeFor(timezone, instant);
  const [y, m, d] = local.date.split("-").map(Number);
  const offset = Math.round((Date.UTC(y!, m! - 1, d!, 0, local.minutes) - instant.getTime()) / 60_000);
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${local.date}T${pad(Math.floor(local.minutes / 60))}:${pad(local.minutes % 60)}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * Converts the model's event description to a validated `CalendarEventPayload`.
 *
 * @returns The payload, or a model-safe error message.
 */
export function toEventPayload(input: EventInput, timezone: string): CalendarEventPayload | { error: string } {
  const lastDay = input.endDate ?? input.date;
  if (lastDay < input.date) return { error: "`endDate` must not be before `date`." };
  let candidate: unknown;
  if (!input.startTime) {
    // All-day: local midnight of the first day to local midnight after the last.
    candidate = {
      title: input.title,
      start: localIso(timezone, input.date, 0),
      end: localIso(timezone, addDays(lastDay, 1), 0),
      allDay: true,
      location: input.location,
      notes: input.notes,
    };
  } else {
    const startMinutes = minutesOf(input.startTime);
    const start = instantFor(timezone, input.date, startMinutes);
    const end = input.endTime
      ? instantFor(timezone, lastDay, minutesOf(input.endTime))
      : new Date(start.getTime() + DEFAULT_EVENT_MINUTES * 60_000);
    if (end <= start) return { error: "The event must end after it starts." };
    candidate = {
      title: input.title,
      start: localIso(timezone, input.date, startMinutes),
      end: input.endTime
        ? localIso(timezone, lastDay, minutesOf(input.endTime))
        : localIso(timezone, input.date, startMinutes + DEFAULT_EVENT_MINUTES),
      allDay: false,
      location: input.location,
      notes: input.notes,
    };
  }
  const parsed = CalendarEventPayload.safeParse(candidate);
  return parsed.success ? parsed.data : { error: "That event isn't valid." };
}

/** The free text of an event (what moderation checks). */
function eventText(event: CalendarEventPayload): string {
  return [event.title, event.location, event.notes].filter(Boolean).join("\n");
}

/** Describes an event payload in one line, for confirmations. */
function describeEvent(event: CalendarEventPayload): string {
  const when = event.allDay
    ? `${event.start.slice(0, 10)}${event.end.slice(0, 10) > addDays(event.start.slice(0, 10), 1) ? ` to ${addDays(event.end.slice(0, 10), -1)}` : ""} (all day)`
    : `${event.start.slice(0, 16).replace("T", " ")} – ${event.end.slice(0, 16).replace("T", " ")}`;
  return `"${event.title}", ${when}${event.location ? `, at ${event.location}` : ""}`;
}

/** The `propose_calendar_event` tool (`propose` only). */
export const proposeCalendarEventTool = defineTool({
  name: "propose_calendar_event",
  description:
    "Propose a new event for the family calendar. It is NOT added yet: a parent gets the request and decides. " +
    "Confirm the details with the person before proposing.",
  inputSchema: EventInput,
  policyField: "tools.calendar",
  permitted: (policy) => effectiveCalendarLevel(policy) === "propose",
  available: calendarConfigured,
  promptHint: () =>
    "propose_calendar_event: suggest an event for the family calendar; a parent approves it before it is added. " +
    "Tell the person a parent will decide.",
  async execute(input, env) {
    const payload = toEventPayload(input, env.timezone);
    if ("error" in payload) return { status: "error", message: payload.error };

    // The model wrote the event text; check it before it becomes a request
    // that parents see (and, once approved, the whole family's calendar).
    const check = await env.moderate({ stage: "output", content: eventText(payload), context: "A calendar event the assistant wants to propose" });
    if (check.verdict === "block") return { status: "blocked", log: { event: payload } };

    // The proposal is a pending `approvals` row on the member's behalf.
    // Nothing reaches the calendar until a parent approves it.
    const approval = await createApproval(env.db, {
      familyId: env.familyId,
      kind: "calendar_event",
      payload,
      requestedBy: env.triggeringUser.id,
    });
    // Best effort: the request is saved and shows in the parents' inbox even
    // if the push fails.
    await notifyParentsOfRequest(env.db, env.services.pushSend, approval).catch((error: unknown) =>
      console.error("[calendar] could not notify parents of a proposal", error),
    );
    return {
      status: "ok",
      text: `Proposal sent to the parents: ${describeEvent(payload)}. It is not in the calendar yet; a parent will approve or decline it.`,
      log: { approvalId: approval.id, event: payload },
    };
  },
});

/** The `create_calendar_event` tool (`write` only; never with a kid present). */
export const createCalendarEventTool = defineTool({
  name: "create_calendar_event",
  description: "Add an event to the family calendar. Confirm the details with the person first.",
  inputSchema: EventInput,
  policyField: "tools.calendar",
  // Hard floor 5 via effectiveCalendarLevel: with a kid present this is at
  // most `propose`, so `write` can't be reached whatever the policy says.
  permitted: (policy) => effectiveCalendarLevel(policy) === "write",
  available: calendarConfigured,
  promptHint: () => "create_calendar_event: add an event to the family calendar directly.",
  async execute(input, env) {
    // Defense in depth for hard floor 5, independent of the runner's check.
    if (effectiveCalendarLevel(env.policy) !== "write") {
      return { status: "error", message: "Adding events directly isn't allowed here." };
    }
    const payload = toEventPayload(input, env.timezone);
    if ("error" in payload) return { status: "error", message: payload.error };

    // The event will be visible to the whole family (kids included) in their
    // calendar apps, outside this chat. The model wrote its text, so check it
    // like a reply before it leaves the server. Moderation failures fail
    // closed (blocked) for this stage when a minor is present.
    const check = await env.moderate({ stage: "output", content: eventText(payload), context: "A calendar event the assistant wants to add" });
    if (check.verdict === "block") return { status: "blocked", log: { event: payload } };

    const calendar = await loadFamilyCalendar(env.db, env.services, env.familyId);
    if (!calendar) return { status: "error", message: "The family calendar isn't set up." };
    await calendar.client.createEvent(calendar.calendarUrl, payload, `family-ai-${randomUUID()}`);
    return { status: "ok", text: `Added to the family calendar: ${describeEvent(payload)}.`, log: { event: payload } };
  },
});
