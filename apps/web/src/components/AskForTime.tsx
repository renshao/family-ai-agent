/**
 * "Ask a parent for more time" for teens and kids: pick how much, add an
 * optional reason, and send an `extra_time` request. Parents get a
 * notification; the answer arrives as a message in the member's chat with
 * the assistant. Asking never changes anything by itself.
 */
import { APPROVAL_REASON_MAX_LENGTH, type CreateApprovalRequest, type PolicyGrantKind } from "@family-ai/shared";
import { Clock } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { formatMinutes } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** Choices offered per kind: small, sensible amounts a parent is likely to say yes to. */
const CHOICES: Record<PolicyGrantKind, number[]> = {
  extra_time: [15, 30, 60],
  extra_turns: [5, 10, 20],
};

/** The ask-for-time panel. `kind` preselects minutes (quiet time) or turns (daily limit). */
export function AskForTime(props: { kind: PolicyGrantKind; compact?: boolean; onClose?: () => void }) {
  const [open, setOpen] = useState(!props.compact);
  const [kind, setKind] = useState<PolicyGrantKind>(props.kind);
  const [amount, setAmount] = useState(CHOICES[props.kind][1]!);
  const [reason, setReason] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function send() {
    setBusy(true);
    try {
      const body: CreateApprovalRequest = { kind: "extra_time", payload: { grantKind: kind, amount, reason: reason.trim() } };
      await api("/api/approvals", { json: body });
      setResult({ ok: true, text: "Sent! A parent will get a notification. Their answer shows up in your chat with the assistant." });
    } catch (err) {
      setResult({
        ok: false,
        text:
          err instanceof ApiError && err.code === "already_pending"
            ? "You already asked. A parent hasn't answered yet."
            : err instanceof ApiError
              ? err.message
              : "Couldn't send. Check your connection.",
      });
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Clock className="size-4" aria-hidden /> Ask a parent for more time
      </Button>
    );
  }

  if (result?.ok) {
    return (
      <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-emerald-900">
        {result.text}
      </p>
    );
  }

  const unit = (value: number) => (kind === "extra_time" ? formatMinutes(value) : `${value} turns`);
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-3">
      <p className="font-medium">Ask a parent for more time</p>
      <div className="flex gap-2" role="radiogroup" aria-label="What to ask for">
        {(["extra_time", "extra_turns"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={kind === value}
            onClick={() => {
              setKind(value);
              setAmount(CHOICES[value][1]!);
            }}
            className={cn("min-h-9 flex-1 rounded-full px-3 text-sm", kind === value ? "bg-indigo-600 text-white" : "bg-white")}
          >
            {value === "extra_time" ? "Later quiet time" : "More turns today"}
          </button>
        ))}
      </div>
      <div className="flex gap-2" role="radiogroup" aria-label="How much">
        {CHOICES[kind].map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={amount === value}
            onClick={() => setAmount(value)}
            className={cn("min-h-11 flex-1 rounded-xl border text-sm", amount === value ? "border-indigo-600 bg-white font-semibold" : "border-neutral-200 bg-white")}
          >
            {unit(value)}
          </button>
        ))}
      </div>
      <Input
        placeholder="Why? (optional)"
        maxLength={APPROVAL_REASON_MAX_LENGTH}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      {result && !result.ok && (
        <p role="alert" className="text-sm text-red-700">
          {result.text}
        </p>
      )}
      <div className="flex gap-2">
        <Button className="flex-1" disabled={busy} onClick={() => void send()}>
          Send to my parents
        </Button>
        {props.onClose && (
          <Button variant="ghost" onClick={props.onClose}>
            Not now
          </Button>
        )}
      </div>
    </div>
  );
}
