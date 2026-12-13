/**
 * Wall-clock time in a family's IANA time zone, using only `Intl` (no
 * dependencies). Quiet hours, daily limits and `usage_daily.local_date` are
 * all computed in the family's zone, including across daylight-saving changes.
 *
 * Calendar dates are "YYYY-MM-DD" strings; times of day are minutes since
 * local midnight.
 */

/** Minutes in a day. */
export const MINUTES_PER_DAY = 24 * 60;

/** A moment as seen on the family's wall clock. */
export type LocalDateTime = {
  /** Local calendar date, "YYYY-MM-DD". */
  date: string;
  /** Day of the week of `date`, 0 = Sunday (matches `WEEKDAYS`). */
  weekday: number;
  /** Minutes since local midnight, 0–1439. */
  minutes: number;
};

/** One cached formatter per time zone; creating them is relatively slow. */
const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Formatter giving numeric local date and 24-hour time in `timezone`.
 *
 * @throws RangeError if `timezone` is not a valid IANA zone.
 */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** Local calendar fields of `instant` in `timezone`. */
function localFields(timezone: string, instant: Date) {
  const fields: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(instant)) {
    if (part.type !== "literal") fields[part.type] = Number(part.value);
  }
  return {
    year: fields.year ?? 0,
    month: fields.month ?? 1,
    day: fields.day ?? 1,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
    second: fields.second ?? 0,
  };
}

/** Formats a UTC-based calendar day as "YYYY-MM-DD". */
function isoDate(utcMillis: number): string {
  return new Date(utcMillis).toISOString().slice(0, 10);
}

/** Parses "YYYY-MM-DD" into UTC midnight milliseconds (a pure calendar value, no zone). */
function parseDate(date: string): number {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

/**
 * The wall-clock date, weekday and time of `now` in `timezone`.
 *
 * @throws RangeError for an invalid time zone.
 */
export function localDateTimeFor(timezone: string, now: Date): LocalDateTime {
  const f = localFields(timezone, now);
  const dayMillis = Date.UTC(f.year, f.month - 1, f.day);
  return {
    date: isoDate(dayMillis),
    weekday: new Date(dayMillis).getUTCDay(),
    minutes: f.hour * 60 + f.minute,
  };
}

/**
 * The family's local calendar date for `now`, "YYYY-MM-DD". This is the key
 * for `usage_daily.local_date`.
 */
export function localDateFor(timezone: string, now: Date): string {
  return localDateTimeFor(timezone, now).date;
}

/** Adds whole calendar days to a "YYYY-MM-DD" date. */
export function addDays(date: string, days: number): string {
  return isoDate(parseDate(date) + days * MINUTES_PER_DAY * 60_000);
}

/** Day of the week of a "YYYY-MM-DD" date, 0 = Sunday. */
export function weekdayOf(date: string): number {
  return new Date(parseDate(date)).getUTCDay();
}

/** Offset of `timezone` from UTC at `instant`, in minutes (e.g. -420 for PDT). */
function offsetMinutes(timezone: string, instant: number): number {
  const f = localFields(timezone, new Date(instant));
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  const wholeSeconds = Math.floor(instant / 1000) * 1000;
  return Math.round((asUtc - wholeSeconds) / 60_000);
}

/**
 * The instant at which the wall clock in `timezone` shows `date` plus
 * `minutes` (which may exceed a day, e.g. 1860 = 07:00 the next day).
 *
 * Daylight saving: for a time skipped by a spring-forward gap, returns the
 * first instant after the gap (02:30 → 03:30 new time); for a time that
 * occurs twice when clocks fall back, returns the first occurrence.
 */
export function instantFor(timezone: string, date: string, minutes: number): Date {
  const wall = parseDate(date) + minutes * 60_000;
  // Guess with the offset at the wall time read as UTC, then correct with the
  // offset at the guessed instant. Two passes settle every real-world zone.
  const firstOffset = offsetMinutes(timezone, wall);
  const first = wall - firstOffset * 60_000;
  const secondOffset = offsetMinutes(timezone, first);
  if (secondOffset === firstOffset) return new Date(first);

  const second = wall - secondOffset * 60_000;
  // Prefer whichever candidate actually shows the requested wall time.
  if (offsetMinutes(timezone, second) === secondOffset) return new Date(second);
  if (offsetMinutes(timezone, first) === firstOffset) return new Date(first);
  // Neither does: the time falls in a spring-forward gap. Use the later one.
  return new Date(Math.max(first, second));
}

/** Parses "HH:MM" into minutes since midnight. */
export function minutesOf(time: string): number {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

/**
 * Formats minutes since midnight for people, e.g. 420 → "7:00 am",
 * 1290 → "9:30 pm". Values of a day or more wrap to the next day's clock.
 */
export function formatClock(minutes: number): string {
  const inDay = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hours24 = Math.floor(inDay / 60);
  const mins = inDay % 60;
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${String(mins).padStart(2, "0")} ${hours24 < 12 ? "am" : "pm"}`;
}
