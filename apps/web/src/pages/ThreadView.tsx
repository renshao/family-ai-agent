/**
 * One reply thread (PLAN.md §11): the root message, its replies (loading
 * older ones as you scroll up), live updates, the agent's streamed reply and
 * typing indicator, reactions, mute, and a composer that replies in the
 * thread. The agent answers here when asked here.
 *
 * Threads are one level deep, so replies here have no thread links and no
 * "Reply in thread" action.
 */
import { Bell, BellOff } from "lucide-react";
import { useCallback, useEffect, useMemo } from "react";
import { useParams } from "react-router";
import { Composer } from "../components/Composer.tsx";
import { MessageList } from "../components/MessageList.tsx";
import { Screen } from "../components/Screen.tsx";
import { TimeGatePrompt } from "../components/TimeGatePrompt.tsx";
import { Button } from "../components/ui/button.tsx";
import { conversationTitle, useAgent, useChat, useChatStore, useDirectoryIndex } from "../lib/chat-context.tsx";
import { useChatScroll } from "../lib/use-chat-scroll.ts";

/** The thread screen, at `/c/:id/t/:rootId`. */
export function ThreadViewPage() {
  const { id = "", rootId = "" } = useParams();
  const store = useChatStore();
  const conversation = useChat((s) => s.conversations[id]);
  const loaded = useChat((s) => s.conversationsLoaded);
  const thread = useChat((s) => s.replyThreads[rootId]);
  const follow = useChat((s) => s.follows[rootId]);
  const streams = useChat((s) => s.streams);
  const agentTyping = useChat((s) => s.typing[rootId] ?? false);
  const directory = useChat((s) => s.directory);
  const meId = useChat((s) => s.me.id);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();

  // Load the thread, and tell the server its conversation is on screen (no pushes for it).
  useEffect(() => {
    store.openReplyThread({ conversationId: id, rootId });
    store.setViewing({ conversationId: id, rootId });
    return () => store.setViewing(null);
  }, [store, id, rootId]);

  // Every loaded reply is now seen (a no-op unless I follow the thread).
  const newestReplyId = thread?.replies.at(-1)?.id;
  const following = follow !== undefined;
  useEffect(() => {
    if (newestReplyId && following && document.visibilityState === "visible") store.markThreadRead(rootId);
  }, [store, rootId, newestReplyId, following]);

  const itemCount = (thread?.replies.length ?? 0) + (thread?.outbox.length ?? 0) + (thread?.root ? 1 : 0);
  const streamLength = Object.values(streams).reduce((n, s) => n + s.length, 0);
  const loadOlder = useCallback(() => void store.loadOlderReplies(rootId), [store, rootId]);
  const scroll = useChatScroll({
    screenKey: rootId,
    contentKey: `${itemCount}:${streamLength}:${agentTyping}`,
    canLoadOlder: Boolean(thread?.nextCursor) && !thread?.loadingOlder,
    loadOlder,
  });

  // Mention suggestions: the agent and the other people in this conversation.
  const candidates = useMemo(() => {
    const members = new Set(conversation?.memberIds ?? []);
    return directory.filter((e) => e.active && e.id !== meId && (e.kind === "agent" || members.has(e.id)));
  }, [directory, conversation?.memberIds, meId]);

  const back = `/c/${id}`;
  if (loaded && !conversation) {
    return (
      <Screen title="Not available" back="/">
        <p className="p-6 text-center text-neutral-500">This conversation isn't available. You may have left it.</p>
      </Screen>
    );
  }

  const title = conversation ? conversationTitle(conversation, agent) : "";
  const isGroup = conversation?.kind === "group";
  const target = { conversationId: id, rootId };
  const replyCount = thread?.root?.thread?.replyCount ?? 0;
  const muted = follow?.muted ?? false;
  const onReact = (messageId: string, key: Parameters<typeof store.setReaction>[2], add: boolean) =>
    void store.setReaction(id, messageId, key, add).catch(() => window.alert("Couldn't save that reaction."));
  const onHide = (messageId: string) =>
    void store.hide(id, messageId).catch(() => window.alert("Couldn't remove that message."));

  return (
    <Screen
      back={back}
      title={
        <span className="block truncate">
          Thread
          {title && <span className="block truncate text-xs font-normal text-neutral-500">{title}</span>}
        </span>
      }
      actions={
        thread?.status === "ready" && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={muted ? "Unmute thread" : "Mute thread"}
            aria-pressed={muted}
            onClick={() =>
              void store
                .setThreadMuted({ conversationId: id, rootId }, !muted)
                .catch(() => window.alert("Couldn't change notifications for this thread."))
            }
          >
            {muted ? <BellOff className="size-6 text-neutral-500" /> : <Bell className="size-6" />}
          </Button>
        )
      }
      bodyRef={scroll.bodyRef}
      onScroll={scroll.onScroll}
      footer={
        <Composer
          candidates={candidates}
          placeholder={
            isGroup ? `Reply (type @${agent?.handle ?? "agent"} to ask ${agent?.displayName ?? "the agent"})` : `Reply to ${title}`
          }
          onSend={(text) => {
            scroll.stickToBottom();
            void store.send(target, text);
          }}
        />
      }
    >
      {thread?.status === "loading" && !thread.root && <p className="p-6 text-center text-neutral-500">Loading…</p>}
      {thread?.status === "error" && (
        <div className="flex flex-col items-center gap-2 p-6 text-center text-red-600">
          Couldn't load this thread.
          <Button variant="outline" onClick={() => void store.loadNewestReplies({ conversationId: id, rootId })}>
            Try again
          </Button>
        </div>
      )}
      {thread?.root && (
        <>
          <MessageList
            messages={[thread.root]}
            outbox={[]}
            streams={streams}
            agentTyping={false}
            isGroup={isGroup}
            directory={directory}
            directoryIndex={directoryIndex}
            meId={meId}
            onHide={onHide}
            onReact={onReact}
            onRetry={() => {}}
            onDiscard={() => {}}
          />
          <div className="flex items-center gap-3 px-4 py-1 text-xs font-medium text-neutral-500">
            <span>{replyCount === 0 ? "No replies yet" : `${replyCount} ${replyCount === 1 ? "reply" : "replies"}`}</span>
            <span className="h-px flex-1 bg-neutral-200" />
          </div>
          {thread.loadingOlder && <p className="py-2 text-center text-xs text-neutral-400">Loading earlier replies…</p>}
          <MessageList
            messages={thread.replies}
            outbox={thread.outbox}
            streams={streams}
            agentTyping={agentTyping}
            isGroup={isGroup}
            directory={directory}
            directoryIndex={directoryIndex}
            meId={meId}
            onHide={onHide}
            onReact={onReact}
            onRetry={(tempId) => void store.retry(target, tempId)}
            onDiscard={(tempId) => store.discard(target, tempId)}
          />
          <TimeGatePrompt messages={thread.replies} meId={meId} />
        </>
      )}
    </Screen>
  );
}
