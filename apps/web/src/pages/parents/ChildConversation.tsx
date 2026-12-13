/**
 * Reading one of a child's conversations (`/parents/children/:id/c/:conversationId`),
 * exactly as the server allows: each message is either shown (with why) or
 * withheld as "private". Flagged messages are highlighted. Read-only.
 */
import type { ChildConversationResponse, OversightMessage, RevealReason } from "@family-ai/shared";
import { Lock, ShieldAlert } from "lucide-react";
import { useParams } from "react-router";
import { MessageBody } from "../../components/MessageBody.tsx";
import { Screen } from "../../components/Screen.tsx";
import { LoadState } from "../../components/parents/common.tsx";
import { useAgent, useChat, useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { useApi } from "../../lib/use-api.ts";
import { cn } from "../../lib/utils.ts";
import { VISIBILITY_EXPLANATIONS } from "./ChildDetail.tsx";

/** Short note on why a message is visible to the parent. */
const REASON_NOTES: Record<RevealReason, string | null> = {
  full: null,
  flagged: "Flagged",
  context: "Shown as context",
  present: null,
};

/** The read-only oversight view of one conversation. */
export function ChildConversationPage() {
  const { id = "", conversationId = "" } = useParams();
  const directoryIndex = useDirectoryIndex();
  const directory = useChat((s) => s.directory);
  const meId = useChat((s) => s.me.id);
  const agent = useAgent();
  const { data, error, status, reload } = useApi<ChildConversationResponse>(`/api/dashboard/children/${id}/conversations/${conversationId}`);
  const child = directoryIndex.get(id);

  const title =
    data?.conversation.kind === "agent_dm"
      ? `${child?.displayName ?? "Child"} & ${agent?.displayName ?? "assistant"}`
      : (data?.conversation.title ?? "Conversation");

  /** Name of a message's sender. */
  const senderName = (message: OversightMessage) =>
    message.senderKind === "agent"
      ? (agent?.displayName ?? "Assistant")
      : message.senderKind === "system"
        ? "Notice"
        : (directoryIndex.get(message.senderUserId ?? "")?.displayName ?? "Someone");

  return (
    <Screen title={title} back={`/parents/children/${id}`}>
      <div className="flex flex-col gap-3 p-4">
        {status === 403 ? (
          <p className="text-sm text-neutral-600">{error}</p>
        ) : (
          <LoadState loading={!data} error={error} onRetry={reload} />
        )}
        {data && <p className="rounded-xl bg-neutral-50 p-3 text-sm text-neutral-600">{VISIBILITY_EXPLANATIONS[data.parentVisibility]}</p>}
        {data?.truncated && <p className="text-xs text-neutral-500">Only the most recent messages are shown.</p>}
        <ol className="flex flex-col gap-2">
          {data?.messages.map((message) => (
            <li
              key={message.id}
              className={cn(
                "rounded-2xl border px-3 py-2",
                message.flagged ? "border-amber-300 bg-amber-50" : "border-neutral-200",
                message.body === null && "border-dashed bg-transparent",
              )}
            >
              <p className="flex items-center gap-1.5 text-xs text-neutral-500">
                <span className={cn("font-medium", message.senderKind === "agent" ? "text-violet-700" : "text-neutral-700")}>{senderName(message)}</span>
                · {formatDateTime(message.createdAt)}
                {message.flagged && <ShieldAlert className="size-3.5 text-amber-700" aria-label="Flagged" />}
                {message.revealedBecause && REASON_NOTES[message.revealedBecause] && <span>· {REASON_NOTES[message.revealedBecause]}</span>}
                {message.status === "blocked" && <span>· withheld from the chat</span>}
                {message.status === "deleted" && <span>· removed by the sender</span>}
              </p>
              {message.body !== null ? (
                <div className="mt-1 text-base">
                  <MessageBody body={message.body} directory={directory} meId={meId} />
                </div>
              ) : (
                <p className="mt-1 flex items-center gap-1.5 text-sm text-neutral-400 italic">
                  <Lock className="size-3.5" aria-hidden /> Private
                </p>
              )}
            </li>
          ))}
        </ol>
      </div>
    </Screen>
  );
}
