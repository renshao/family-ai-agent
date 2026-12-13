/**
 * React bindings for the {@link ChatStore}: one store per signed-in session,
 * provided to every chat screen, plus hooks to read state and look up names.
 */
import type { ConversationSummary, DirectoryEntry, MeResponse } from "@family-ai/shared";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChatStore, type ChatState } from "./chat-store.ts";

const ChatContext = createContext<ChatStore | null>(null);

/**
 * Creates the chat store for `me`, connects it while mounted, and provides it.
 *
 * @param props.onSignedOut Called if the server ends the session.
 */
export function ChatProvider(props: { me: MeResponse; onSignedOut: () => void; children: ReactNode }) {
  const [store] = useState(() => new ChatStore(props.me, props.onSignedOut));
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  return <ChatContext.Provider value={store}>{props.children}</ChatContext.Provider>;
}

/** The chat store, for calling actions. Throws outside a {@link ChatProvider}. */
export function useChatStore(): ChatStore {
  const store = useContext(ChatContext);
  if (!store) throw new Error("useChatStore must be used inside <ChatProvider>.");
  return store;
}

/**
 * Subscribes to part of the chat state. The selector must return something
 * already in the state (not a newly built array or object), or React would
 * re-render forever; derive lists with `useMemo` in the component instead.
 */
export function useChat<T>(selector: (state: ChatState) => T): T {
  const store = useChatStore();
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}

/** Directory lookup by id, rebuilt only when the directory changes. */
export function useDirectoryIndex(): Map<string, DirectoryEntry> {
  const directory = useChat((s) => s.directory);
  return useMemo(() => new Map(directory.map((e) => [e.id, e])), [directory]);
}

/** The family's agent, once the directory has loaded. */
export function useAgent(): DirectoryEntry | undefined {
  const directory = useChat((s) => s.directory);
  return directory.find((e) => e.kind === "agent");
}

/** Title to show for a conversation: the group title, or the agent's name for an agent DM. */
export function conversationTitle(conversation: ConversationSummary, agent: DirectoryEntry | undefined): string {
  if (conversation.kind === "agent_dm") return agent?.displayName ?? "Assistant";
  return conversation.title ?? "Group";
}
