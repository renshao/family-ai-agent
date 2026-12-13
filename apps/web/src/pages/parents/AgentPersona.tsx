/**
 * The assistant's persona (`/parents/agent`): name, @handle and personality
 * notes. Parents can read it; admins can change it. The notes shape tone
 * only: the server puts them below every safety rule, which they can't change.
 */
import { AGENT_NAME_MAX_LENGTH, PERSONA_MAX_LENGTH, type AgentProfile } from "@family-ai/shared";
import { useEffect, useState, type FormEvent } from "react";
import { Screen } from "../../components/Screen.tsx";
import { Card, LoadState } from "../../components/parents/common.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input, Label } from "../../components/ui/input.tsx";
import { ApiError, api } from "../../lib/api.ts";
import { useChat } from "../../lib/chat-context.tsx";
import { useApi } from "../../lib/use-api.ts";

/** The persona editor screen. */
export function AgentPersonaPage() {
  const me = useChat((s) => s.me);
  const loaded = useApi<AgentProfile>("/api/agent");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!loaded.data) return;
    setName(loaded.data.name);
    setHandle(loaded.data.handle);
    setPersona(loaded.data.personaPrompt);
  }, [loaded.data]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      await api<AgentProfile>("/api/agent", { method: "PUT", json: { name, handle, personaPrompt: persona } });
      // Names and handles appear everywhere in the chat; reload to pick them up.
      setStatus("Saved. Reload the app to see the new name everywhere.");
    } catch (err) {
      setStatus(err instanceof ApiError ? err.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  }

  const readOnly = !me.isAdmin;
  return (
    <Screen title="Assistant persona" back="/parents">
      <form onSubmit={submit} className="flex flex-col gap-4 p-4">
        <LoadState loading={!loaded.data} error={loaded.error} onRetry={loaded.reload} />
        {readOnly && <p className="text-sm text-neutral-500">Only a family admin can change this.</p>}
        <Card>
          <Label text="Name">
            <Input required maxLength={AGENT_NAME_MAX_LENGTH} disabled={readOnly} value={name} onChange={(e) => setName(e.target.value)} />
          </Label>
          <Label text="Handle (what people type after @)">
            <Input
              required
              autoCapitalize="none"
              autoCorrect="off"
              disabled={readOnly}
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
            />
          </Label>
          <Label text="Personality">
            <textarea
              maxLength={PERSONA_MAX_LENGTH}
              disabled={readOnly}
              className="min-h-40 rounded-xl border border-neutral-300 p-3 text-base font-normal"
              placeholder="Warm and curious. Loves dinosaurs and bad puns. Calls our dog Biscuit 'the boss'."
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
            />
            <span className="text-right text-xs font-normal text-neutral-500">
              {persona.length} / {PERSONA_MAX_LENGTH}
            </span>
          </Label>
          <p className="text-sm text-neutral-500">
            This shapes tone and style only. Safety rules, content settings and limits always come first and can't be changed here.
          </p>
        </Card>
        {status && (
          <p role="status" className="text-sm text-neutral-700">
            {status}
          </p>
        )}
        {!readOnly && (
          <Button type="submit" disabled={busy}>
            Save
          </Button>
        )}
      </form>
    </Screen>
  );
}
