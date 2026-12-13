/**
 * One approval request in the parents' inbox: who asked for what (with the
 * child's reason), what approving will actually do, and approve/deny buttons
 * for admins. Server errors (e.g. "@x is already taken") are shown inline.
 */
import { describeApprovalRequest, type ApprovalView, type DirectoryEntry } from "@family-ai/shared";
import { useState } from "react";
import { ApiError, api } from "../../lib/api.ts";
import { formatDateTime } from "../../lib/format.ts";
import { Button } from "../ui/button.tsx";
import { Pill } from "./common.tsx";

/** What approving does, in plain words, so a parent knows the consequence before tapping. */
function consequence(approval: ApprovalView, name: string): string {
  const payload = approval.payload as Record<string, unknown>;
  if (approval.kind === "extra_time") {
    return payload.grantKind === "extra_turns"
      ? `${name} gets ${String(payload.amount)} extra turns, until midnight tonight. Their settings don't change.`
      : `${name}'s quiet time starts ${String(payload.amount)} minutes later, for tonight only. Their settings don't change.`;
  }
  if (approval.kind === "handle_change") {
    return `${name}'s @handle changes for everyone in the family. Old messages still show the right person.`;
  }
  return "The event is added to the family calendar.";
}

/** An approval card. `canDecide` is true for admins; `onDecided` refreshes the list. */
export function ApprovalCard(props: {
  approval: ApprovalView;
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  canDecide: boolean;
  onDecided: () => void;
}) {
  const { approval } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requester = approval.requestedBy ? props.directoryIndex.get(approval.requestedBy) : undefined;
  const decider = approval.decidedBy ? props.directoryIndex.get(approval.decidedBy) : undefined;
  const name = requester?.displayName ?? "Someone";
  const reason = (approval.payload as { reason?: unknown }).reason;

  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/approvals/${approval.id}/decision`, { json: { decision } });
      props.onDecided();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save the decision. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-3">
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium">
          {name} asks for {describeApprovalRequest(approval.kind, approval.payload)}
        </p>
        {approval.status !== "pending" && (
          <Pill tone={approval.status === "approved" ? "green" : "neutral"}>
            {approval.status === "approved" ? "Approved" : "Denied"}
            {decider ? ` by ${decider.displayName}` : ""}
          </Pill>
        )}
      </div>
      {typeof reason === "string" && reason && <p className="text-sm text-neutral-700">“{reason}”</p>}
      <p className="text-xs text-neutral-500">Asked {formatDateTime(approval.createdAt)}</p>
      {approval.status === "pending" && (
        <>
          <p className="text-sm text-neutral-600">If you approve: {consequence(approval, name)}</p>
          {props.canDecide ? (
            <div className="flex gap-2">
              <Button className="flex-1" disabled={busy} onClick={() => void decide("approve")}>
                Approve
              </Button>
              <Button className="flex-1" variant="outline" disabled={busy} onClick={() => void decide("deny")}>
                Deny
              </Button>
            </div>
          ) : (
            <p className="text-sm text-neutral-500">Only a family admin can decide.</p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </li>
  );
}
