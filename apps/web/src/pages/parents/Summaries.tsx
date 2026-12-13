/**
 * Weekly summaries (`/parents/summaries`): one card per week, one row per
 * child, counts only (the server never stores message text in a digest).
 */
import type { WeeklyDigestListResponse, WeeklyDigestView } from "@family-ai/shared";
import { Screen } from "../../components/Screen.tsx";
import { Card, LoadState } from "../../components/parents/common.tsx";
import { useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatCost, formatDayMonth } from "../../lib/format.ts";
import { useApi } from "../../lib/use-api.ts";

/** The weekly summaries screen. */
export function SummariesPage() {
  const directoryIndex = useDirectoryIndex();
  const { data, error, reload } = useApi<WeeklyDigestListResponse>("/api/dashboard/digests");

  // Group by week, newest first (the server already sorts that way).
  const weeks = new Map<string, WeeklyDigestView[]>();
  for (const digest of data?.digests ?? []) weeks.set(digest.weekStart, [...(weeks.get(digest.weekStart) ?? []), digest]);

  return (
    <Screen title="Weekly summaries" back="/parents">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-neutral-500">
          Every Monday morning you get a summary of last week for each child who has it turned on: numbers only, never what anyone wrote.
        </p>
        <LoadState loading={!data} error={error} onRetry={reload} />
        {data?.digests.length === 0 && <p className="text-sm text-neutral-500">No summaries yet. The first one arrives next Monday.</p>}
        {[...weeks.entries()].map(([weekStart, digests]) => (
          <Card key={weekStart} title={`Week of ${formatDayMonth(weekStart)} – ${formatDayMonth(digests[0]!.weekEnd)}`}>
            <ul className="flex flex-col divide-y divide-neutral-100">
              {digests.map((digest) => {
                const s = digest.stats;
                return (
                  <li key={digest.id} className="py-2">
                    <p className="font-medium">{directoryIndex.get(digest.userId)?.displayName ?? "Child"}</p>
                    <dl className="grid grid-cols-2 gap-x-4 text-sm text-neutral-700">
                      <Row label="Turns" value={String(s.turns)} />
                      <Row label="Active days" value={`${s.activeDays} of 7`} />
                      <Row label="Cost" value={formatCost(s.costMicros)} />
                      <Row label="Flagged / blocked" value={`${s.flagged} / ${s.blocked}`} />
                      <Row label="Distress signals" value={String(s.distress)} strong={s.distress > 0} />
                      <Row label="Quiet time / limit stops" value={`${s.quietHoursRefusals} / ${s.limitRefusals}`} />
                    </dl>
                  </li>
                );
              })}
            </ul>
          </Card>
        ))}
      </div>
    </Screen>
  );
}

/** One label/value pair. */
function Row(props: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-2 py-0.5">
      <dt className="text-neutral-500">{props.label}</dt>
      <dd className={props.strong ? "font-semibold text-amber-800" : "tabular-nums"}>{props.value}</dd>
    </div>
  );
}
