/**
 * The activity log (`/parents/audit`): every agent turn, newest first, with
 * its outcome, model, tokens, cost and tool calls, and the exact merged
 * policy it ran under on request. No message text: that is only readable in
 * a child's conversation view, under their visibility setting.
 */
import type { AgentTurnStatus, AuditResponse, AuditTurn, TurnPolicyResponse } from "@family-ai/shared";
import { useEffect, useState } from "react";
import { Screen } from "../../components/Screen.tsx";
import { LoadState, Pill } from "../../components/parents/common.tsx";
import { Button } from "../../components/ui/button.tsx";
import { ApiError, api } from "../../lib/api.ts";
import { useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatCost, formatDateTime } from "../../lib/format.ts";

/** Plain words and a tone for each turn outcome. */
const STATUS_LABELS: Record<AgentTurnStatus, { label: string; tone: "green" | "amber" | "red" | "neutral" }> = {
  running: { label: "Running", tone: "neutral" },
  completed: { label: "Answered", tone: "green" },
  blocked_time: { label: "Quiet hours", tone: "neutral" },
  blocked_limit: { label: "Limit reached", tone: "neutral" },
  blocked_input: { label: "Message blocked", tone: "amber" },
  blocked_output: { label: "Reply blocked", tone: "amber" },
  error: { label: "Error", tone: "red" },
};

/** The audit log screen. */
export function AuditPage() {
  const directoryIndex = useDirectoryIndex();
  const [turns, setTurns] = useState<AuditTurn[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load(before: string | null) {
    try {
      const page = await api<AuditResponse>(`/api/dashboard/turns${before ? `?before=${before}` : ""}`);
      setTurns((current) => (before ? [...(current ?? []), ...page.turns] : page.turns));
      setCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load the log.");
    }
  }

  useEffect(() => {
    void load(null);
  }, []);

  return (
    <Screen title="Activity log" back="/parents">
      <div className="flex flex-col gap-3 p-4">
        <LoadState loading={turns === null} error={error} onRetry={() => void load(null)} />
        {turns?.length === 0 && <p className="text-sm text-neutral-500">No activity yet.</p>}
        <ul className="flex flex-col gap-2">
          {turns?.map((turn) => (
            <TurnRow key={turn.id} turn={turn} who={directoryIndex.get(turn.triggeredByUserId ?? "")?.displayName ?? "Someone"} />
          ))}
        </ul>
        {cursor && (
          <Button variant="outline" onClick={() => void load(cursor)}>
            Load older
          </Button>
        )}
      </div>
    </Screen>
  );
}

/** One turn, with an on-demand policy snapshot. */
function TurnRow(props: { turn: AuditTurn; who: string }) {
  const { turn } = props;
  const [policy, setPolicy] = useState<string | null>(null);
  const status = STATUS_LABELS[turn.status];

  async function showPolicy() {
    if (policy !== null) return setPolicy(null);
    try {
      const body = await api<TurnPolicyResponse>(`/api/dashboard/turns/${turn.id}/policy`);
      setPolicy(JSON.stringify(body.policySnapshot, null, 2));
    } catch {
      setPolicy("Couldn't load the policy.");
    }
  }

  return (
    <li className="flex flex-col gap-1.5 rounded-2xl border border-neutral-200 p-3 text-sm">
      <div className="flex items-center gap-2">
        <span className="flex-1 font-medium">
          {props.who} · {turn.conversationKind === "agent_dm" ? "private chat" : "group"}
        </span>
        <Pill tone={status.tone}>{status.label}</Pill>
      </div>
      <p className="text-neutral-600">
        {formatDateTime(turn.startedAt)} · {turn.model ?? "no model"} · {(turn.inputTokens + turn.outputTokens).toLocaleString()} tokens ·{" "}
        {formatCost(turn.costMicros)}
      </p>
      {turn.toolCalls.length > 0 && (
        <ul className="flex flex-col gap-1 rounded-xl bg-neutral-50 p-2">
          {turn.toolCalls.map((call) => (
            <li key={call.id}>
              <span className="font-medium">{call.tool}</span> · {call.status}
              {call.moderationVerdict && call.moderationVerdict !== "allow" ? ` · ${call.moderationVerdict}` : ""}
              {call.latencyMs !== null ? ` · ${call.latencyMs} ms` : ""}
              {call.args !== null ? (
                <code className="mt-0.5 block truncate text-xs text-neutral-500">{JSON.stringify(call.args)}</code>
              ) : (
                <span className="block text-xs text-neutral-400">Details private</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="self-start text-indigo-600" onClick={() => void showPolicy()}>
        {policy === null ? "Show the rules it ran under" : "Hide rules"}
      </button>
      {policy !== null && <pre className="max-h-64 overflow-auto rounded-xl bg-neutral-900 p-2 text-xs text-neutral-100">{policy}</pre>}
    </li>
  );
}
