/**
 * The family profile (`/parents/family`, parents): facts the assistant knows
 * about the family, each with an audience. The visibility rule is explained
 * where the audience is picked: the assistant only brings a fact up when
 * everyone in the chat is on its list, so a birthday surprise stays a surprise.
 */
import { FACT_CATEGORY_SUGGESTIONS, FACT_MAX_LENGTH, type DirectoryEntry, type FactView } from "@family-ai/shared";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { MemberPicker } from "../../components/MemberPicker.tsx";
import { Screen } from "../../components/Screen.tsx";
import { Card, LoadState } from "../../components/parents/common.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input, Label } from "../../components/ui/input.tsx";
import { ApiError, api } from "../../lib/api.ts";
import { useAgent, useChat, useDirectoryIndex } from "../../lib/chat-context.tsx";
import { useApi } from "../../lib/use-api.ts";

/** The family profile screen. */
export function FamilyProfilePage() {
  const { data, error, reload } = useApi<{ facts: FactView[] }>("/api/facts");
  const directory = useChat((s) => s.directory);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();
  const people = useMemo(() => directory.filter((e) => e.kind === "user" && e.active), [directory]);
  const [editing, setEditing] = useState<string | "new" | null>(null);

  // Group by category (the server sorts by category already).
  const groups = new Map<string, FactView[]>();
  for (const fact of data?.facts ?? []) groups.set(fact.category, [...(groups.get(fact.category) ?? []), fact]);

  return (
    <Screen title="Family profile" back="/parents">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-neutral-600">
          Things {agent?.displayName ?? "the assistant"} knows about your family. Each fact has a list of people who may know it.
        </p>
        <LoadState loading={!data} error={error} onRetry={reload} />
        {editing === "new" ? (
          <FactForm
            people={people}
            agentName={agent?.displayName ?? "The assistant"}
            onDone={() => {
              setEditing(null);
              reload();
            }}
          />
        ) : (
          <Button variant="outline" onClick={() => setEditing("new")}>
            <Plus className="size-5" /> Add a fact
          </Button>
        )}
        {data?.facts.length === 0 && <p className="text-sm text-neutral-500">No facts yet.</p>}
        {[...groups.entries()].map(([category, facts]) => (
          <Card key={category} title={<span className="capitalize">{category}</span>}>
            <ul className="flex flex-col gap-3">
              {facts.map((fact) =>
                editing === fact.id ? (
                  <li key={fact.id}>
                    <FactForm
                      fact={fact}
                      people={people}
                      agentName={agent?.displayName ?? "The assistant"}
                      onDone={() => {
                        setEditing(null);
                        reload();
                      }}
                    />
                  </li>
                ) : (
                  <li key={fact.id} className="flex items-start gap-2">
                    <div className="flex-1">
                      <p>{fact.content}</p>
                      <p className="text-xs text-neutral-500">
                        Known to: {fact.audience.map((id) => directoryIndex.get(id)?.displayName ?? "someone").join(", ")}
                      </p>
                    </div>
                    <Button variant="ghost" size="icon" aria-label="Edit fact" onClick={() => setEditing(fact.id)}>
                      <Pencil className="size-5" />
                    </Button>
                  </li>
                ),
              )}
            </ul>
          </Card>
        ))}
      </div>
    </Screen>
  );
}

/** Add or edit one fact. */
function FactForm(props: { fact?: FactView; people: readonly DirectoryEntry[]; agentName: string; onDone: () => void }) {
  const [content, setContent] = useState(props.fact?.content ?? "");
  const [category, setCategory] = useState(props.fact?.category ?? "general");
  // New facts start with everyone; narrowing the list is a deliberate choice.
  const [audience, setAudience] = useState<Set<string>>(() => new Set(props.fact?.audience ?? props.people.map((p) => p.id)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const body = { content, category, audience: [...audience] };
    try {
      if (props.fact) await api(`/api/facts/${props.fact.id}`, { method: "PUT", json: body });
      else await api("/api/facts", { json: body });
      props.onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save the fact.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!props.fact || !window.confirm("Delete this fact?")) return;
    try {
      await api(`/api/facts/${props.fact.id}`, { method: "DELETE" });
      props.onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't delete the fact.");
    }
  }

  const names = props.people.filter((p) => audience.has(p.id)).map((p) => p.displayName);
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/40 p-3">
      <Label text="Fact">
        <textarea
          required
          maxLength={FACT_MAX_LENGTH}
          className="min-h-20 rounded-xl border border-neutral-300 bg-white p-3 text-base font-normal"
          placeholder="Soccer practice is on Tuesdays at 5 pm."
          value={content}
          onChange={(e) => setContent(e.target.value)}
        />
      </Label>
      <Label text="Category">
        <Input list="fact-categories" value={category} onChange={(e) => setCategory(e.target.value)} />
        <datalist id="fact-categories">
          {FACT_CATEGORY_SUGGESTIONS.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      </Label>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium text-neutral-700">Who may know this</p>
        <p className="text-sm text-neutral-600">
          {props.agentName} only mentions this when everyone in the chat is on this list.
          {names.length > 0 && names.length < props.people.length && ` In a chat with anyone else, it stays unsaid.`}
        </p>
        <MemberPicker
          people={props.people}
          selected={audience}
          onToggle={(id) =>
            setAudience((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || audience.size === 0} className="flex-1">
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={props.onDone}>
          Cancel
        </Button>
        {props.fact && (
          <Button type="button" variant="ghost" className="text-red-600" aria-label="Delete fact" onClick={() => void remove()}>
            <Trash2 className="size-5" />
          </Button>
        )}
      </div>
    </form>
  );
}
