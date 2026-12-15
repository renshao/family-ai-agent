/**
 * One conversation: history (loading older pages as you scroll up), live
 * updates, the streamed agent reply and typing indicator, and the composer.
 */
import { isMinorRole, type ChatMessage } from "@family-ai/shared";
import { Info } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { AskForTime } from "../components/AskForTime.tsx";
import { Composer } from "../components/Composer.tsx";
import { MessageList } from "../components/MessageList.tsx";
import { Screen } from "../components/Screen.tsx";
import { Button, buttonVariants } from "../components/ui/button.tsx";
import { conversationTitle, useAgent, useChat, useChatStore, useDirectoryIndex } from "../lib/chat-context.tsx";
import { timeGateNoticeKind } from "../lib/time-gate-notice.ts";

/** Within this many px of the bottom counts as "at the bottom" (new messages keep it scrolled down). */
const STICK_TO_BOTTOM_PX = 120;

/** Within this many px of the top, older history is loaded. */
const LOAD_OLDER_PX = 200;

/** The conversation screen. */
export function ConversationViewPage() {
  const { id = "" } = useParams();
  const store = useChatStore();
  const conversation = useChat((s) => s.conversations[id]);
  const loaded = useChat((s) => s.conversationsLoaded);
  const thread = useChat((s) => s.threads[id]);
  const streams = useChat((s) => s.streams);
  const agentTyping = useChat((s) => s.typing[id] ?? false);
  const directory = useChat((s) => s.directory);
  const meId = useChat((s) => s.me.id);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();

  const body = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  /** Scroll height before an older page was prepended, to keep the view still. */
  const heightBeforeOlder = useRef<number | null>(null);

  // Load history, and tell the server this conversation is on screen (no pushes for it).
  useEffect(() => {
    store.openThread(id);
    store.setViewing(id);
    atBottom.current = true;
    return () => store.setViewing(null);
  }, [store, id]);

  // Everything loaded is now seen.
  const newestId = thread?.messages.at(-1)?.id;
  useEffect(() => {
    if (newestId && document.visibilityState === "visible") store.markRead(id);
  }, [store, id, newestId]);

  // Keep position: stick to the bottom for new messages, stay still when older ones load.
  const itemCount = (thread?.messages.length ?? 0) + (thread?.outbox.length ?? 0);
  const streamLength = Object.values(streams).reduce((n, s) => n + s.length, 0);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    if (heightBeforeOlder.current !== null) {
      el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
      heightBeforeOlder.current = null;
    } else if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [itemCount, streamLength, agentTyping]);

  const onScroll = useCallback(() => {
    const el = body.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX;
    if (el.scrollTop < LOAD_OLDER_PX && thread?.nextCursor && !thread.loadingOlder) {
      heightBeforeOlder.current = el.scrollHeight;
      void store.loadOlder(id);
    }
  }, [store, id, thread?.nextCursor, thread?.loadingOlder]);

  // Mention suggestions: the agent and the other people in this conversation.
  const candidates = useMemo(() => {
    const members = new Set(conversation?.memberIds ?? []);
    return directory.filter((e) => e.active && e.id !== meId && (e.kind === "agent" || members.has(e.id)));
  }, [directory, conversation?.memberIds, meId]);

  if (loaded && !conversation) {
    return (
      <Screen title="Not available" back="/">
        <p className="p-6 text-center text-neutral-500">This conversation isn't available. You may have left it.</p>
      </Screen>
    );
  }

  const title = conversation ? conversationTitle(conversation, agent) : "";
  const isGroup = conversation?.kind === "group";

  return (
    <Screen
      back="/"
      title={
        isGroup ? (
          <Link to={`/c/${id}/info`} className="block truncate">
            {title}
            <span className="block text-xs font-normal text-neutral-500">{conversation.memberIds.length} people</span>
          </Link>
        ) : (
          title
        )
      }
      actions={
        isGroup && (
          <Link to={`/c/${id}/info`} aria-label="Group info" className={buttonVariants({ variant: "ghost", size: "icon" })}>
            <Info className="size-6" />
          </Link>
        )
      }
      bodyRef={body}
      onScroll={onScroll}
      footer={
        <Composer
          candidates={candidates}
          placeholder={isGroup ? `Message (type @${agent?.handle ?? "agent"} to ask ${agent?.displayName ?? "the agent"})` : `Message ${title}`}
          onSend={(text) => {
            atBottom.current = true;
            void store.send(id, text);
          }}
        />
      }
    >
      {thread?.loadingOlder && <p className="py-2 text-center text-xs text-neutral-400">Loading earlier messages…</p>}
      {thread?.status === "loading" && <p className="p-6 text-center text-neutral-500">Loading…</p>}
      {thread?.status === "error" && (
        <div className="flex flex-col items-center gap-2 p-6 text-center text-red-600">
          Couldn't load messages.
          <Button variant="outline" onClick={() => void store.loadNewest(id)}>
            Try again
          </Button>
        </div>
      )}
      {thread && (
        <MessageList
          messages={thread.messages}
          outbox={thread.outbox}
          streams={streams}
          agentTyping={agentTyping}
          isGroup={isGroup}
          directory={directory}
          directoryIndex={directoryIndex}
          meId={meId}
          onHide={(messageId) => void store.hide(id, messageId).catch(() => window.alert("Couldn't remove that message."))}
          onReact={(messageId, key, add) =>
            void store.setReaction(id, messageId, key, add).catch(() => window.alert("Couldn't save that reaction."))
          }
          onRetry={(tempId) => void store.retry(id, tempId)}
          onDiscard={(tempId) => store.discard(id, tempId)}
        />
      )}
      {thread && <TimeGatePrompt messages={thread.messages} meId={meId} />}
      {thread?.status === "ready" && thread.messages.length === 0 && thread.outbox.length === 0 && !isGroup && (
        <p className="p-6 text-center text-sm text-neutral-500">
          This is your private chat with {title}. Only you can see it.
        </p>
      )}
    </Screen>
  );
}

/**
 * Step 5: when the newest message is the assistant's "quiet time" or "out of
 * turns" notice in reply to this teen or kid, offer to ask a parent for more
 * time right there. Only for the member whose message triggered it (in a
 * group, the notice is about whoever asked), and dismissable.
 */
function TimeGatePrompt(props: { messages: readonly ChatMessage[]; meId: string }) {
  const role = useChat((s) => s.me.role);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const last = props.messages.at(-1);
  const kind = last ? timeGateNoticeKind(last) : null;
  const trigger = props.messages.at(-2);
  if (!last || !kind || !isMinorRole(role) || dismissed === last.id || trigger?.senderUserId !== props.meId) return null;
  return (
    <div className="px-4 pb-4">
      <AskForTime kind={kind === "quiet_hours" ? "extra_time" : "extra_turns"} onClose={() => setDismissed(last.id)} />
    </div>
  );
}
