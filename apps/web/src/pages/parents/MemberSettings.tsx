/**
 * One member's settings (`/parents/members/:id`, admins): the policy editor
 * with save, and "give extra time now" grants. The server re-checks every
 * hard floor; its field errors are shown next to the fields.
 */
import {
  MAX_GRANT_EXTRA_MINUTES,
  MAX_GRANT_EXTRA_TURNS,
  isMinorRole,
  type CreateGrantRequest,
  type MemberPolicyResponse,
  type PolicyConfig,
  type PolicyGrantKind,
} from "@family-ai/shared";
import { useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router";
import { Screen } from "../../components/Screen.tsx";
import { Card, LoadState } from "../../components/parents/common.tsx";
import { PolicyEditor, type FieldErrors } from "../../components/parents/PolicyEditor.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input, Label } from "../../components/ui/input.tsx";
import { ApiError, api } from "../../lib/api.ts";
import { useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatMinutes } from "../../lib/format.ts";
import { useApi } from "../../lib/use-api.ts";

/** The member settings screen. */
export function MemberSettingsPage() {
  const { id = "" } = useParams();
  const directoryIndex = useDirectoryIndex();
  const name = directoryIndex.get(id)?.displayName ?? "Member";
  const loaded = useApi<MemberPolicyResponse>(`/api/policies/members/${id}`);
  const [config, setConfig] = useState<PolicyConfig | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (loaded.data) setConfig(loaded.data.config);
  }, [loaded.data]);

  async function save() {
    if (!config) return;
    setSaving(true);
    setErrors({});
    setStatus(null);
    // Drop blank lines the text areas keep while typing.
    const clean: PolicyConfig = {
      ...config,
      content: { ...config.content, customRules: config.content.customRules.map((r) => r.trim()).filter(Boolean) },
      tools: { ...config.tools, domainAllowlist: config.tools.domainAllowlist.map((d) => d.trim().toLowerCase()).filter(Boolean) },
    };
    try {
      const saved = await api<MemberPolicyResponse>(`/api/policies/members/${id}`, { method: "PUT", json: { config: clean } });
      setConfig(saved.config);
      setStatus("Saved. It applies from the next message.");
    } catch (err) {
      if (err instanceof ApiError) {
        setStatus(err.message);
        setErrors(fieldErrorsFrom(err));
      } else {
        setStatus("Couldn't save. Check your connection.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen
      title={name}
      back="/parents/members"
      footer={
        config && (
          <div className="flex items-center gap-3 p-3">
            <p className="flex-1 text-sm text-neutral-600" role="status">
              {status}
            </p>
            <Button disabled={saving} onClick={() => void save()}>
              Save
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-4 p-4">
        <LoadState loading={!loaded.data} error={loaded.error} onRetry={loaded.reload} />
        {loaded.data?.usingRoleDefault && (
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
            {name}'s saved settings couldn't be used, so the safe defaults for their role are in force. Review and save to fix it.
          </p>
        )}
        {loaded.data && isMinorRole(loaded.data.role) && <GrantForm userId={id} name={name} />}
        {loaded.data && config && (
          <PolicyEditor role={loaded.data.role} name={name} config={config} onChange={setConfig} errors={errors} />
        )}
      </div>
    </Screen>
  );
}

/** Turns the server's field issues into errors by dotted path inside the config. */
function fieldErrorsFrom(error: ApiError): FieldErrors {
  const result: FieldErrors = {};
  for (const issue of error.issues) {
    // The request wraps the config as { config }; the policy service reports
    // paths inside the config already. Accept both.
    const path = issue.path[0] === "config" ? issue.path.slice(1) : issue.path;
    result[path.join(".")] = issue.message;
  }
  return result;
}

/** End of today on this device's clock (the family's time zone, in practice). */
function endOfToday(): Date {
  const date = new Date();
  date.setHours(23, 59, 59, 0);
  return date;
}

/** Tomorrow at noon: after tonight's quiet hours have ended, so the extra minutes cover tonight only. */
function tomorrowNoon(): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(12, 0, 0, 0);
  return date;
}

/** "Give extra time now": a grant without a request from the child. */
function GrantForm(props: { userId: string; name: string }) {
  const [kind, setKind] = useState<PolicyGrantKind>("extra_turns");
  const [amount, setAmount] = useState(10);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const max = kind === "extra_turns" ? MAX_GRANT_EXTRA_TURNS : MAX_GRANT_EXTRA_MINUTES;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const expiresAt = (kind === "extra_turns" ? endOfToday() : tomorrowNoon()).toISOString();
      const body: CreateGrantRequest = { kind, amount, expiresAt };
      await api(`/api/policies/members/${props.userId}/grants`, { json: body });
      setMessage(
        kind === "extra_turns"
          ? `${props.name} has ${amount} extra turns until midnight.`
          : `${props.name}'s quiet time starts ${formatMinutes(amount)} later tonight.`,
      );
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "Couldn't give the extra time.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Give extra time now">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <div className="flex gap-2">
          <Label text="What" className="flex-1">
            <select
              className="min-h-11 rounded-xl border border-neutral-300 bg-white px-3 text-base font-normal"
              value={kind}
              onChange={(e) => setKind(e.target.value as PolicyGrantKind)}
            >
              <option value="extra_turns">Extra turns today</option>
              <option value="extra_time">Later quiet time tonight (minutes)</option>
            </select>
          </Label>
          <Label text="How many" className="w-28">
            <Input type="number" min={1} max={max} value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
          </Label>
        </div>
        <p className="text-xs text-neutral-500">Settings don't change; this only lasts {kind === "extra_turns" ? "until midnight" : "for tonight"}.</p>
        <Button type="submit" variant="outline" disabled={busy}>
          Give it
        </Button>
        {message && (
          <p role="status" className="text-sm text-neutral-700">
            {message}
          </p>
        )}
      </form>
    </Card>
  );
}
