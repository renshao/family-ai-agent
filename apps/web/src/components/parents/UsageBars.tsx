/**
 * One member's daily agent turns as a simple bar chart (CSS, no chart
 * library), with their daily limit as a dashed line, a tap-to-read value
 * line, and the same numbers as a table for screen readers and anyone who
 * prefers figures. One member per chart (small multiples), so a single hue
 * is enough and no legend is needed.
 */
import type { MemberUsage } from "@family-ai/shared";
import { useState } from "react";
import { formatCost, formatShortDate } from "../../lib/format.ts";
import { cn } from "../../lib/utils.ts";

/** Height of the plot area in px. */
const PLOT_HEIGHT = 112;

/** A usage bar chart for one member. */
export function UsageBars(props: { usage: MemberUsage; name: string }) {
  const { days, dailyTurnLimit } = props.usage;
  const [selected, setSelected] = useState<number | null>(null);
  // Scale to the larger of the busiest day and the limit, so the limit line always fits.
  const max = Math.max(1, dailyTurnLimit ?? 0, ...days.map((d) => d.turns));
  const shown = selected !== null ? days[selected] : undefined;
  const labelEvery = days.length > 10 ? Math.ceil(days.length / 5) : 1;

  return (
    <figure className="flex flex-col gap-2">
      <div className="relative flex items-end gap-[2px]" style={{ height: PLOT_HEIGHT }} role="group" aria-label={`Daily turns for ${props.name}`}>
        {dailyTurnLimit !== null && (
          <div
            className="pointer-events-none absolute inset-x-0 border-t border-dashed border-neutral-400"
            style={{ bottom: (dailyTurnLimit / max) * PLOT_HEIGHT }}
            aria-hidden
          >
            <span className="absolute -top-4 right-0 bg-white px-1 text-[10px] text-neutral-500">limit {dailyTurnLimit}</span>
          </div>
        )}
        {days.map((day, index) => (
          <button
            key={day.date}
            type="button"
            className="flex h-full flex-1 items-end"
            aria-label={`${formatShortDate(day.date)}: ${day.turns} turns, ${formatCost(day.costMicros)}`}
            aria-pressed={selected === index}
            onClick={() => setSelected(selected === index ? null : index)}
          >
            <span
              className={cn(
                "block w-full rounded-t-[4px]",
                selected === index ? "bg-indigo-800" : "bg-indigo-500",
                day.turns === 0 && "h-px rounded-none bg-neutral-300",
              )}
              style={day.turns > 0 ? { height: Math.max(2, (day.turns / max) * PLOT_HEIGHT) } : undefined}
            />
          </button>
        ))}
      </div>
      <div className="flex gap-[2px] text-[10px] text-neutral-500" aria-hidden>
        {days.map((day, index) => (
          <span key={day.date} className="flex-1 truncate text-center">
            {index % labelEvery === 0 ? formatShortDate(day.date) : ""}
          </span>
        ))}
      </div>
      <figcaption className="min-h-5 text-sm text-neutral-600" aria-live="polite">
        {shown
          ? `${formatShortDate(shown.date)}: ${shown.turns} turns · ${shown.tokens.toLocaleString()} tokens · ${formatCost(shown.costMicros)}`
          : "Tap a bar for that day's numbers."}
      </figcaption>
      <details className="text-sm">
        <summary className="cursor-pointer text-neutral-500">Show as table</summary>
        <table className="mt-2 w-full text-left">
          <thead>
            <tr className="text-neutral-500">
              <th className="font-medium">Day</th>
              <th className="text-right font-medium">Turns</th>
              <th className="text-right font-medium">Cost</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => (
              <tr key={day.date}>
                <td>{formatShortDate(day.date)}</td>
                <td className="text-right tabular-nums">{day.turns}</td>
                <td className="text-right tabular-nums">{formatCost(day.costMicros)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

/** A compact figure with a label, e.g. "42 / turns this week". */
export function StatTile(props: { value: string; label: string }) {
  return (
    <div className="flex flex-1 flex-col rounded-xl bg-neutral-50 px-3 py-2">
      <span className="text-lg font-semibold tabular-nums">{props.value}</span>
      <span className="text-xs text-neutral-500">{props.label}</span>
    </div>
  );
}
