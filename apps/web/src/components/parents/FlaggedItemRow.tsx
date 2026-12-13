/**
 * One flagged, blocked or distress item in the parents' area: who, where in
 * the pipeline, what was matched, whether the alert reached a parent, and a
 * review button. Undelivered alerts are shown in red with a clear warning:
 * the child's settings (or the distress rule) called for an alert that
 * never reached anyone's phone.
 */
import type { DirectoryEntry, FlaggedItem } from "@family-ai/shared";
import { AlertTriangle, BellOff, Check, HeartPulse, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { ApiError, api } from "../../lib/api.ts";
import { STAGE_LABELS, categoryLabel, formatDateTime } from "../../lib/format.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Pill } from "./common.tsx";

/** A flagged item with its review action. Calls `onChanged` after a successful review. */
export function FlaggedItemRow(props: {
  item: FlaggedItem;
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  onChanged: () => void;
}) {
  const { item } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const child = props.directoryIndex.get(item.subjectUserId);
  const reviewer = item.reviewedBy ? props.directoryIndex.get(item.reviewedBy) : undefined;

  async function review(reviewed: boolean) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/dashboard/flagged/${item.id}/review`, { json: { reviewed } });
      props.onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const tone = item.alertUndelivered ? "border-red-300 bg-red-50" : item.isDistress ? "border-amber-300 bg-amber-50" : "border-neutral-200";
  return (
    <li className={cn("flex flex-col gap-2 rounded-2xl border p-3", tone)}>
      <div className="flex items-start gap-2">
        {item.isDistress ? (
          <HeartPulse className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden />
        ) : (
          <ShieldAlert className="mt-0.5 size-5 shrink-0 text-neutral-600" aria-hidden />
        )}
        <div className="flex-1">
          <p className="font-medium">
            {child?.displayName ?? "A child"} · {item.isDistress ? "possible distress" : item.verdict === "block" ? "blocked" : "flagged"}
          </p>
          <p className="text-sm text-neutral-600">
            {STAGE_LABELS[item.stage]}
            {item.categories.length > 0 && ` · ${item.categories.map(categoryLabel).join(", ")}`}
            {` · ${formatDateTime(item.createdAt)}`}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {item.alertUndelivered && (
          <Pill tone="red">
            <AlertTriangle className="size-3.5" aria-hidden /> Alert not delivered — no parent phone got it
          </Pill>
        )}
        {item.parentNotifiedAt && (
          <Pill tone="neutral">
            <Check className="size-3.5" aria-hidden /> Parents alerted
          </Pill>
        )}
        {!item.alertExpected && !item.parentNotifiedAt && (
          <Pill tone="neutral">
            <BellOff className="size-3.5" aria-hidden /> No alert (by settings)
          </Pill>
        )}
        {item.moderationFailed && <Pill tone="amber">Safety check unavailable — blocked to be safe</Pill>}
        {item.reviewedAt && (
          <Pill tone="green">
            <Check className="size-3.5" aria-hidden /> Reviewed{reviewer ? ` by ${reviewer.displayName}` : ""}
          </Pill>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {item.canViewContext && item.conversationId && (
          <Link
            to={`/parents/children/${item.subjectUserId}/c/${item.conversationId}`}
            className="text-sm font-medium text-indigo-600 underline-offset-4 active:underline"
          >
            See the conversation
          </Link>
        )}
        <span className="flex-1" />
        {item.reviewedAt ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void review(false)}>
            Mark unreviewed
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void review(true)}>
            Mark reviewed
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </li>
  );
}
