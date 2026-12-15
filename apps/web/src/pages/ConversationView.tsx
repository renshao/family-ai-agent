/**
 * One conversation's main timeline: history (loading older pages as you
 * scroll up), live updates, the streamed agent reply and typing indicator,
 * reactions, links into reply threads, and the composer.
 *
 * A push notification for a thread reply links to `/c/:id?thread=:rootId`
 * (set by the server); that opens the thread screen instead.
 */
import { Info } from "lucide-react";
import { useCallback, useEffect, useMemo } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { Composer } from "../components/Composer.tsx";
import { MessageList } from "../components/MessageList.tsx";
import { Screen } from "../components/Screen.tsx";
import { TimeGatePrompt } from "../components/TimeGatePrompt.tsx";
import { Button, buttonVariants } from "../components/ui/button.tsx";
import { conversationTitle, useAgent, useChat, useChatStore, useDirectoryIndex } from "../lib/chat-context.tsx";
import { useChatScroll } from "../lib/use-chat-scroll.ts";

/** The conversation screen. */
export function ConversationViewPage() {
  const { id = "" } = useParams();
  const [search] = useSearchParams();
  const threadFromLink = search.get("thread");
  if (threadFromLink) return <Navigate to={threadPath(id, threadFromLink)} replace />;
  return <ConversationTimeline id={id} />;
}

/** Path of a thread's screen. */
export function threadPath(conversationId: string, rootId: string): string {
  return `/c/${conversationId}/t/${rootId}`;
}

/** The main timeline of conversation `id`. */
function ConversationTimeline(props: { id: string }) {
  const { id } = props;
  const store = useChatStore();
  const navigate = useNavigate();
  const conversation = useChat((s) => s.conversations[id]);
  const loaded = useChat((s) => s.conversationsLoaded);
  const history = useChat((s) => s.histories[id]);
  const follows = useChat((s) => s.follows);
  const streams = useChat((s) => s.streams);
  const agentTyping = useChat((s) => s.typing[id] ?? false);
  const directory = useChat((s) => s.directory);
  const meId = useChat((s) => s.me.id);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();

  // Load history, and tell the server this conversation is on screen (no pushes for it).
  useEffect(() => {
    store.openHistory(id);
    store.setViewing({ conversationId: id, rootId: null });
    return () => store.setViewing(null);
  }, [store, id]);

  // Everything loaded is now seen.
  const newestId = history?.messages.at(-1)?.id;
  useEffect(() => {
    if (newestId && document.visibilityState === "visible") store.markRead(id);
  }, [store, id, newestId]);

  const itemCount = (history?.messages.length ?? 0) + (history?.outbox.length ?? 0);
  const streamLength = Object.values(streams).reduce((n, s) => n + s.length, 0);
  const loadOlder = useCallback(() => void store.loadOlder(id), [store, id]);
  const scroll = useChatScroll({
    screenKey: id,
    contentKey: `${itemCount}:${streamLength}:${agentTyping}`,
    canLoadOlder: Boolean(history?.nextCursor) && !history?.loadingOlder,
    loadOlder,
  });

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
  const target = { conversationId: id, rootId: null };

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
      bodyRef={scroll.bodyRef}
      onScroll={scroll.onScroll}
      footer={
        <Composer
          candidates={candidates}
          placeholder={isGroup ? `Message (type @${agent?.handle ?? "agent"} to ask ${agent?.displayName ?? "the agent"})` : `Message ${title}`}
          onSend={(text) => {
            scroll.stickToBottom();
            void store.send(target, text);
          }}
        />
      }
    >
      {history?.loadingOlder && <p className="py-2 text-center text-xs text-neutral-400">Loading earlier messages…</p>}
      {history?.status === "loading" && <p className="p-6 text-center text-neutral-500">Loading…</p>}
      {history?.status === "error" && (
        <div className="flex flex-col items-center gap-2 p-6 text-center text-red-600">
          Couldn't load messages.
          <Button variant="outline" onClick={() => void store.loadNewest(id)}>
            Try again
          </Button>
        </div>
      )}
      {history && (
        <MessageList
          messages={history.messages}
          outbox={history.outbox}
          streams={streams}
          agentTyping={agentTyping}
          isGroup={isGroup}
          directory={directory}
          directoryIndex={directoryIndex}
          meId={meId}
          follows={follows}
          onOpenThread={(rootId) => navigate(threadPath(id, rootId))}
          onHide={(messageId) => void store.hide(id, messageId).catch(() => window.alert("Couldn't remove that message."))}
          onReact={(messageId, key, add) =>
            void store.setReaction(id, messageId, key, add).catch(() => window.alert("Couldn't save that reaction."))
          }
          onRetry={(tempId) => void store.retry(target, tempId)}
          onDiscard={(tempId) => store.discard(target, tempId)}
        />
      )}
      {history && <TimeGatePrompt messages={history.messages} meId={meId} />}
      {history?.status === "ready" && history.messages.length === 0 && history.outbox.length === 0 && !isGroup && (
        <p className="p-6 text-center text-sm text-neutral-500">
          This is your private chat with {title}. Only you can see it.
        </p>
      )}
    </Screen>
  );
}
