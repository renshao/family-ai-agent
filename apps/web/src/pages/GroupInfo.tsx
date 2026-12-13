/**
 * Group info: rename, members (add, remove for parents, leave), mute, and
 * whether the agent answers every message.
 */
import { CONVERSATION_TITLE_MAX_LENGTH } from "@family-ai/shared";
import { LogOut, UserPlus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { MemberPicker } from "../components/MemberPicker.tsx";
import { Screen } from "../components/Screen.tsx";
import { Avatar } from "../components/ui/avatar.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { ApiError } from "../lib/api.ts";
import { useAgent, useChat, useChatStore, useDirectoryIndex } from "../lib/chat-context.tsx";

/** The group info screen. */
export function GroupInfoPage() {
  const { id = "" } = useParams();
  const store = useChatStore();
  const navigate = useNavigate();
  const conversation = useChat((s) => s.conversations[id]);
  const directory = useChat((s) => s.directory);
  const me = useChat((s) => s.me);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();
  const [title, setTitle] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [toAdd, setToAdd] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const others = useMemo(
    () =>
      directory.filter(
        (e) => e.kind === "user" && e.active && !(conversation?.memberIds ?? []).includes(e.id),
      ),
    [directory, conversation?.memberIds],
  );

  if (!conversation || conversation.kind !== "group") {
    return (
      <Screen title="Group info" back="/">
        <p className="p-6 text-center text-neutral-500">This group isn't available.</p>
      </Screen>
    );
  }

  /** Runs an action, showing its error message if it fails. */
  async function run(action: () => Promise<void>) {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    }
  }

  const isParent = me.role === "parent";

  return (
    <Screen title="Group info" back={`/c/${id}`}>
      <div className="flex flex-col gap-6 p-4">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const next = title?.trim();
            if (next) void run(() => store.updateConversation(id, { title: next })).then(() => setTitle(null));
          }}
        >
          <Input
            aria-label="Group name"
            maxLength={CONVERSATION_TITLE_MAX_LENGTH}
            value={title ?? conversation.title ?? ""}
            onChange={(e) => setTitle(e.target.value)}
          />
          {title !== null && title.trim() !== conversation.title && (
            <Button type="submit" disabled={!title.trim()}>
              Save
            </Button>
          )}
        </form>

        <section className="flex flex-col">
          <Switch
            label="Mute notifications"
            checked={conversation.muted}
            onChange={(muted) => void run(() => store.setMuted(id, muted))}
          />
          <Switch
            label={`${agent?.displayName ?? "Agent"} answers every message`}
            description={`Off: only when someone types @${agent?.handle ?? "agent"}.`}
            checked={conversation.agentMode === "always"}
            onChange={(on) => void run(() => store.updateConversation(id, { agentMode: on ? "always" : "mention" }))}
          />
        </section>

        <section>
          <h2 className="mb-1 text-sm font-medium text-neutral-700">{conversation.memberIds.length} people</h2>
          <ul className="divide-y divide-neutral-100">
            {conversation.memberIds.map((memberId) => {
              const person = directoryIndex.get(memberId);
              return (
                <li key={memberId} className="flex min-h-14 items-center gap-3 py-2">
                  <Avatar entry={person} />
                  <span className="flex-1">
                    <span className="block font-medium">
                      {person?.displayName ?? "Someone"}
                      {memberId === me.id && " (you)"}
                    </span>
                    {person && <span className="block text-sm text-neutral-500">@{person.handle}</span>}
                  </span>
                  {isParent && memberId !== me.id && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${person?.displayName ?? "member"}`}
                      onClick={() => {
                        if (window.confirm(`Remove ${person?.displayName ?? "this person"} from the group?`)) {
                          void run(() => store.removeMember(id, memberId));
                        }
                      }}
                    >
                      <X className="size-5" />
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>

          {adding ? (
            <div className="mt-2 rounded-2xl border border-neutral-200 p-3">
              <MemberPicker
                people={others}
                selected={toAdd}
                onToggle={(personId) =>
                  setToAdd((current) => {
                    const next = new Set(current);
                    if (!next.delete(personId)) next.add(personId);
                    return next;
                  })
                }
              />
              <div className="mt-2 flex gap-2">
                <Button
                  disabled={toAdd.size === 0}
                  onClick={() =>
                    void run(async () => {
                      await store.addMembers(id, [...toAdd]);
                      setAdding(false);
                      setToAdd(new Set());
                    })
                  }
                >
                  Add
                </Button>
                <Button variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            others.length > 0 && (
              <Button variant="ghost" className="mt-1 text-indigo-600" onClick={() => setAdding(true)}>
                <UserPlus className="size-5" /> Add people
              </Button>
            )
          )}
          <p className="mt-2 text-xs text-neutral-500">
            New people can read earlier messages in this group.
          </p>
        </section>

        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

        <Button
          variant="outline"
          className="text-red-600"
          onClick={() => {
            if (!window.confirm("Leave this group? You won't see its messages anymore.")) return;
            void run(async () => {
              await store.removeMember(id, me.id);
              navigate("/", { replace: true });
            });
          }}
        >
          <LogOut className="size-5" /> Leave group
        </Button>
      </div>
    </Screen>
  );
}
