/**
 * The teen/kid part of the Me screen (PLAN.md §8 step 5, §6.5): what their
 * parents can see, their quiet hours and daily turns in plain words, a way
 * to ask for more time or a new @handle, and their requests with answers.
 * Everything here is about the member themselves; nothing about anyone else.
 */
import {
  HandleSchema,
  describeApprovalRequest,
  type AccessStatusResponse,
  type ApprovalListResponse,
  type MyPolicyResponse,
} from "@family-ai/shared";
import { Eye, Moon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, api } from "../lib/api.ts";
import { useAgent } from "../lib/chat-context.tsx";
import { describeQuietHours, formatDateTime, formatMinutes } from "../lib/format.ts";
import { useApi } from "../lib/use-api.ts";
import { AskForTime } from "./AskForTime.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** The oversight and limits sections for teens and kids. */
export function MyOversight() {
  const policy = useApi<MyPolicyResponse>("/api/policies/me");
  const access = useApi<AccessStatusResponse>("/api/access/me");
  const requests = useApi<ApprovalListResponse>("/api/approvals");
  const agent = useAgent();
  const agentName = agent?.displayName ?? "the assistant";

  return (
    <>
      {policy.data?.parentVisibility && (
        <section className="flex gap-3 rounded-2xl bg-sky-50 p-4">
          <Eye className="mt-0.5 size-5 shrink-0 text-sky-700" aria-hidden />
          <div>
            <p className="font-medium">{policy.data.parentVisibility}</p>
            <p className="text-sm text-neutral-600">If something seems really wrong, your parents always get told, so they can help.</p>
          </div>
        </section>
      )}

      {policy.data && access.data && (
        <section className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-4">
          <h2 className="font-semibold">Your time with {agentName}</h2>
          {access.data.quietNow && access.data.quietUntil && (
            <p className="flex items-center gap-2 rounded-xl bg-indigo-50 p-2 text-sm text-indigo-900">
              <Moon className="size-4" aria-hidden /> It's quiet time now, until {formatDateTime(access.data.quietUntil)}.
            </p>
          )}
          <ul className="list-disc pl-5 text-sm text-neutral-700">
            {describeQuietHours(policy.data.config.access.quietHours).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="text-sm text-neutral-700">
            {access.data.dailyTurnLimit === null
              ? `You can ask ${agentName} as much as you like.`
              : `You can ask ${agentName} ${access.data.dailyTurnLimit} times a day${
                  access.data.extraTurns > 0 ? ` (plus ${access.data.extraTurns} extra today)` : ""
                }. Today you've asked ${access.data.turnsUsedToday} ${access.data.turnsUsedToday === 1 ? "time" : "times"}.`}
          </p>
          {access.data.extraMinutes > 0 && (
            <p className="text-sm text-neutral-700">Tonight your quiet time starts {formatMinutes(access.data.extraMinutes)} later.</p>
          )}
          <AskForTime kind={access.data.turnLimitReached ? "extra_turns" : "extra_time"} compact />
        </section>
      )}

      <HandleChangeForm onSent={requests.reload} />

      {requests.data && requests.data.approvals.length > 0 && (
        <section className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-4">
          <h2 className="font-semibold">Your requests</h2>
          <ul className="flex flex-col gap-1 text-sm">
            {requests.data.approvals.slice(0, 10).map((request) => (
              <li key={request.id} className="flex justify-between gap-2">
                <span>{describeApprovalRequest(request.kind, request.payload)}</span>
                <span className={request.status === "approved" ? "text-emerald-700" : request.status === "denied" ? "text-neutral-500" : "text-amber-700"}>
                  {request.status === "pending" ? "waiting" : request.status === "approved" ? "yes" : "no"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** Ask for a new @handle; a parent approves it. */
function HandleChangeForm(props: { onSent: () => void }) {
  const [open, setOpen] = useState(false);
  const [handle, setHandle] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Check the format here first, with the same rules the server uses.
    const parsed = HandleSchema.safeParse(handle);
    if (!parsed.success) return setMessage({ ok: false, text: parsed.error.issues[0]?.message ?? "That handle won't work." });
    setBusy(true);
    try {
      await api("/api/approvals", { json: { kind: "handle_change", payload: { newHandle: parsed.data } } });
      setMessage({ ok: true, text: `Asked for @${parsed.data}. A parent will decide.` });
      props.onSent();
    } catch (err) {
      setMessage({
        ok: false,
        text: err instanceof ApiError && err.code === "already_pending" ? "You already asked for a new handle." : err instanceof ApiError ? err.message : "Couldn't send.",
      });
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button variant="outline" onClick={() => setOpen(true)}>
        Ask for a new @handle
      </Button>
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-4">
      <h2 className="font-semibold">Ask for a new @handle</h2>
      <p className="text-sm text-neutral-500">2–20 letters, numbers or _, starting with a letter. A parent says yes or no.</p>
      <Input autoCapitalize="none" autoCorrect="off" placeholder="new_handle" value={handle} onChange={(e) => setHandle(e.target.value)} />
      {message && (
        <p role={message.ok ? "status" : "alert"} className={message.ok ? "text-sm text-emerald-800" : "text-sm text-red-700"}>
          {message.text}
        </p>
      )}
      <Button type="submit" disabled={busy || message?.ok === true}>
        Send request
      </Button>
    </form>
  );
}
