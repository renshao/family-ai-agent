/**
 * Formatting for the parents' area and the kid screens: money, dates,
 * durations, quiet hours in plain words, and moderation labels.
 */
import { WEEKDAYS, type AccessConfig, type ModerationStage } from "@family-ai/shared";

/** Millionths of a dollar per dollar (the unit of every `costMicros` field). */
const MICROS_PER_USD = 1_000_000;

/** Formats a cost in micro-dollars, e.g. 12_345 → "$0.01", 0 → "$0.00", tiny but non-zero → "<$0.01". */
export function formatCost(costMicros: number): string {
  if (costMicros > 0 && costMicros < 5_000) return "<$0.01";
  return `$${(costMicros / MICROS_PER_USD).toFixed(2)}`;
}

/** "2026-12-14" → "Mon 14" (short, for chart axes). Calendar dates, so no time-zone shift. */
export function formatShortDate(date: string): string {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString([], { weekday: "short", day: "numeric", timeZone: "UTC" });
}

/** "2026-12-07" → "Dec 7". */
export function formatDayMonth(date: string): string {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

/** A timestamp as e.g. "Mon, Dec 14, 9:05 PM". */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "21:30" → "9:30 pm". */
export function formatClockTime(time: string): string {
  const [h = 0, m = 0] = time.split(":").map(Number);
  const hours12 = h % 12 === 0 ? 12 : h % 12;
  return `${hours12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

/** Minutes as words, e.g. 30 → "30 minutes", 90 → "1 hour 30 minutes". */
export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (rest > 0 || hours === 0) parts.push(`${rest} ${rest === 1 ? "minute" : "minutes"}`);
  return parts.join(" ");
}

/** Day names for each quiet-hours key. */
const DAY_NAMES: Record<(typeof WEEKDAYS)[number], string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

/** Full day name for a quiet-hours key ("fri" → "Friday"). */
export function dayName(key: (typeof WEEKDAYS)[number]): string {
  return DAY_NAMES[key];
}

/**
 * Quiet hours in kid-friendly sentences, grouping evenings with the same
 * window, e.g. ["Sunday to Thursday nights: quiet from 8:30 pm to 7:00 am",
 * "Friday and Saturday nights: quiet from 9:30 pm to 8:00 am"].
 */
export function describeQuietHours(quietHours: AccessConfig["quietHours"]): string[] {
  const groups = new Map<string, (typeof WEEKDAYS)[number][]>();
  for (const key of WEEKDAYS) {
    const window = quietHours[key];
    const label = window ? `quiet from ${formatClockTime(window.start)} to ${formatClockTime(window.end)}` : "no quiet time";
    groups.set(label, [...(groups.get(label) ?? []), key]);
  }
  return [...groups.entries()].map(([label, days]) => `${joinDays(days)} nights: ${label}`);
}

/** Names a set of days compactly: consecutive runs as "Sunday to Thursday", others joined with "and". */
function joinDays(days: (typeof WEEKDAYS)[number][]): string {
  if (days.length === 7) return "All";
  const indexes = days.map((d) => WEEKDAYS.indexOf(d));
  const consecutive = indexes.every((value, i) => i === 0 || value === indexes[i - 1]! + 1);
  if (consecutive && days.length > 2) return `${dayName(days[0]!)} to ${dayName(days.at(-1)!)}`;
  return days.map(dayName).join(days.length === 2 ? " and " : ", ");
}

/** Parent-facing names for moderation stages. */
export const STAGE_LABELS: Record<ModerationStage, string> = {
  input: "Their message",
  tool_output: "A tool result",
  output: "The assistant's reply",
  image_prompt: "An image request",
  image: "A generated image",
};

/** "selfHarm" / "distress:self_harm" → "self harm". */
export function categoryLabel(category: string): string {
  return category
    .replace(/^distress:/, "distress: ")
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
}
