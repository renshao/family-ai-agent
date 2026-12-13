/** New group screen: a title, who's in it, and when the agent joins in. */
import { CONVERSATION_TITLE_MAX_LENGTH, type AgentMode } from "@family-ai/shared";
import { useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { MemberPicker } from "../components/MemberPicker.tsx";
import { Screen } from "../components/Screen.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input, Label } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { ApiError } from "../lib/api.ts";
import { useAgent, useChat, useChatStore } from "../lib/chat-context.tsx";

/** The new-group screen. */
export function NewGroupPage() {
  const store = useChatStore();
  const navigate = useNavigate();
  const directory = useChat((s) => s.directory);
  const meId = useChat((s) => s.me.id);
  const agent = useAgent();
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [agentMode, setAgentMode] = useState<AgentMode>("mention");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const people = useMemo(
    () => directory.filter((e) => e.kind === "user" && e.active && e.id !== meId),
    [directory, meId],
  );

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const id = await store.createGroup({ title: title.trim(), memberIds: [...selected], agentMode });
      navigate(`/c/${id}`, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't create the group.");
      setBusy(false);
    }
  }

  return (
    <Screen title="New group" back="/">
      <form onSubmit={create} className="flex flex-col gap-5 p-4">
        <Label text="Group name">
          <Input
            required
            autoFocus
            maxLength={CONVERSATION_TITLE_MAX_LENGTH}
            placeholder="e.g. Dinner plans"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Label>
        <section>
          <h2 className="text-sm font-medium text-neutral-700">People</h2>
          <MemberPicker people={people} selected={selected} onToggle={toggle} />
        </section>
        <Switch
          label={`${agent?.displayName ?? "Agent"} answers every message`}
          description={`Off: ${agent?.displayName ?? "the agent"} only answers when someone types @${agent?.handle ?? "agent"}.`}
          checked={agentMode === "always"}
          onChange={(on) => setAgentMode(on ? "always" : "mention")}
        />
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <Button type="submit" size="lg" disabled={busy || !title.trim()}>
          Create group
        </Button>
      </form>
    </Screen>
  );
}
