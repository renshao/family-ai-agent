/**
 * Client-side chat state: the family directory, the member's conversations,
 * loaded message history, optimistic sends, streamed agent text and typing
 * indicators, kept current by the WebSocket.
 *
 * The server is the source of truth. Realtime events are applied as they
 * arrive, and after every (re)connect the store refetches, so anything missed
 * while the phone was asleep is filled in.
 */
import type {
  ChatMessage,
  ConversationListResponse,
  ConversationSummary,
  DirectoryEntry,
  DirectoryResponse,
  MeResponse,
  MessagePage,
  MessageReaction,
  ReactionKey,
  ReactionsResponse,
  RealtimeEvent,
  ThreadSummary,
} from "@family-ai/shared";
import { ApiError, api } from "./api.ts";
import { addMyReaction, removeMyReaction } from "./reactions.ts";
import { RealtimeClient, type RealtimeStatus } from "./realtime.ts";

/** How long a typing indicator survives without an "off" event, in ms (agent crashed, socket lost). */
const TYPING_TIMEOUT_MS = 90_000;

/** A message being sent, shown before the server confirms it. */
export type OutgoingMessage = {
  /** Local id, never sent to the server. */
  tempId: string;
  /** The text as typed (with plain @handles). */
  body: string;
  /** When it was queued (ISO 8601). */
  createdAt: string;
  /** True once sending failed; the UI offers retry or discard. */
  failed: boolean;
};

/** Loaded history of one conversation. */
export type Thread = {
  /** Confirmed messages, oldest first (sorted by time-ordered id). */
  messages: ChatMessage[];
  /** Messages still being sent by this device. */
  outbox: OutgoingMessage[];
  /** Cursor for older history, or null when everything is loaded. */
  nextCursor: string | null;
  /** Load state of the newest page. */
  status: "loading" | "ready" | "error";
  /** Whether an older page is being fetched. */
  loadingOlder: boolean;
};

/** Everything the chat screens render from. Replaced (never mutated) on each change. */
export type ChatState = {
  /** The signed-in member. */
  me: MeResponse;
  /** Family members and the agent. */
  directory: DirectoryEntry[];
  /** The member's conversations by id. */
  conversations: Record<string, ConversationSummary>;
  /** Whether the conversation list has loaded at least once. */
  conversationsLoaded: boolean;
  /** Loaded histories by conversation id. */
  threads: Record<string, Thread>;
  /** Agent reply text streamed so far, by (pending) message id. */
  streams: Record<string, string>;
  /** Conversations where the agent is currently working on a reply. */
  typing: Record<string, boolean>;
  /** WebSocket state. */
  connection: RealtimeStatus;
};

/** Holds {@link ChatState} and every action that changes it. */
export class ChatStore {
  #state: ChatState;
  readonly #listeners = new Set<() => void>();
  readonly #realtime: RealtimeClient;
  /** Conversation on screen (and visible), whose new messages are marked read at once. */
  #viewing: string | null = null;
  /** Newest message id we told the server we read, per conversation (avoids repeat calls). */
  readonly #readSent = new Map<string, string>();
  readonly #typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * @param me The signed-in member.
   * @param onSignedOut Called when the server ends the session (sign-out elsewhere, suspension).
   */
  constructor(me: MeResponse, onSignedOut: () => void) {
    this.#state = {
      me,
      directory: [],
      conversations: {},
      conversationsLoaded: false,
      threads: {},
      streams: {},
      typing: {},
      connection: "connecting",
    };
    this.#realtime = new RealtimeClient({
      onEvent: (event) => this.#onEvent(event),
      onStatus: (connection) => this.#set({ connection }),
      onUnauthorized: onSignedOut,
    });
  }

  // -- subscription (for useSyncExternalStore) ------------------------------

  /** Registers a change listener; returns the unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** The current state snapshot. */
  getState = (): ChatState => this.#state;

  #set(patch: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>)) {
    const changes = typeof patch === "function" ? patch(this.#state) : patch;
    this.#state = { ...this.#state, ...changes };
    for (const listener of this.#listeners) listener();
  }

  // -- lifecycle -------------------------------------------------------------

  /** Connects the WebSocket. The first `hello` triggers the initial load. */
  start(): void {
    this.#realtime.start();
    void this.refreshAll();
  }

  /** Disconnects (sign-out or unmount). */
  stop(): void {
    this.#realtime.stop();
    for (const timer of this.#typingTimers.values()) clearTimeout(timer);
  }

  /** Reloads the directory, the conversation list and every open thread's newest page. */
  async refreshAll(): Promise<void> {
    await Promise.all([
      this.loadDirectory(),
      this.loadConversations(),
      ...Object.keys(this.#state.threads).map((id) => this.loadNewest(id)),
    ]).catch((error: unknown) => console.warn("Refresh failed.", error));
  }

  /** Marks which conversation is on screen (null when none). */
  setViewing(conversationId: string | null): void {
    this.#viewing = conversationId;
    this.#realtime.setViewing(conversationId);
  }

  // -- loading ---------------------------------------------------------------

  /** Loads the family directory. */
  async loadDirectory(): Promise<void> {
    const { entries } = await api<DirectoryResponse>("/api/directory");
    this.#set({ directory: entries });
  }

  /** Loads the conversation list (the server creates the agent DM on first load). */
  async loadConversations(): Promise<void> {
    const { conversations } = await api<ConversationListResponse>("/api/conversations");
    this.#set({
      conversations: Object.fromEntries(conversations.map((c) => [c.id, c])),
      conversationsLoaded: true,
    });
  }

  /** Refetches one conversation; drops it if the member no longer belongs to it. */
  async refreshConversation(id: string): Promise<void> {
    try {
      const summary = await api<ConversationSummary>(`/api/conversations/${id}`);
      this.#putSummary(summary);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        this.#set((s) => {
          const { [id]: _gone, ...conversations } = s.conversations;
          const { [id]: _thread, ...threads } = s.threads;
          return { conversations, threads };
        });
        return;
      }
      throw error;
    }
  }

  /** Loads a thread the first time it is opened. */
  openThread(id: string): void {
    if (!this.#state.threads[id]) void this.loadNewest(id);
  }

  /** Fetches the newest page of a thread and merges it in. */
  async loadNewest(id: string): Promise<void> {
    if (!this.#state.threads[id]) this.#putThread(id, emptyThread("loading"));
    try {
      const page = await api<MessagePage>(`/api/conversations/${id}/messages`);
      const current = this.#state.threads[id];
      const known = current?.messages ?? [];
      const newestKnown = known.at(-1)?.id;
      const oldestFetched = page.messages[0]?.id;
      // If more arrived than one page holds, there is a gap: start over from this page.
      const gap = newestKnown !== undefined && oldestFetched !== undefined && page.nextCursor !== null && oldestFetched > newestKnown;
      this.#putThread(id, {
        ...(current ?? emptyThread("ready")),
        messages: gap ? page.messages : mergeMessages(known, page.messages),
        nextCursor: gap || known.length === 0 ? page.nextCursor : (current?.nextCursor ?? null),
        status: "ready",
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return this.refreshConversation(id);
      this.#putThread(id, { ...(this.#state.threads[id] ?? emptyThread("error")), status: "error" });
    }
  }

  /** Fetches the next older page of a thread. */
  async loadOlder(id: string): Promise<void> {
    const thread = this.#state.threads[id];
    if (!thread?.nextCursor || thread.loadingOlder) return;
    this.#putThread(id, { ...thread, loadingOlder: true });
    try {
      const page = await api<MessagePage>(`/api/conversations/${id}/messages?before=${thread.nextCursor}`);
      const latest = this.#state.threads[id] ?? thread;
      this.#putThread(id, {
        ...latest,
        messages: mergeMessages(page.messages, latest.messages),
        nextCursor: page.nextCursor,
        loadingOlder: false,
      });
    } catch {
      this.#putThread(id, { ...(this.#state.threads[id] ?? thread), loadingOlder: false });
    }
  }

  // -- messages --------------------------------------------------------------

  /** Sends a message, showing it immediately and confirming it when the server answers. */
  async send(conversationId: string, body: string): Promise<void> {
    const outgoing: OutgoingMessage = {
      tempId: `temp-${crypto.randomUUID()}`,
      body,
      createdAt: new Date().toISOString(),
      failed: false,
    };
    this.#updateThread(conversationId, (t) => ({ ...t, outbox: [...t.outbox, outgoing] }));
    await this.#deliver(conversationId, outgoing);
  }

  /** Retries a failed send. */
  async retry(conversationId: string, tempId: string): Promise<void> {
    const outgoing = this.#state.threads[conversationId]?.outbox.find((o) => o.tempId === tempId);
    if (!outgoing) return;
    this.#updateThread(conversationId, (t) => ({
      ...t,
      outbox: t.outbox.map((o) => (o.tempId === tempId ? { ...o, failed: false } : o)),
    }));
    await this.#deliver(conversationId, outgoing);
  }

  /** Drops a failed send. */
  discard(conversationId: string, tempId: string): void {
    this.#updateThread(conversationId, (t) => ({ ...t, outbox: t.outbox.filter((o) => o.tempId !== tempId) }));
  }

  async #deliver(conversationId: string, outgoing: OutgoingMessage) {
    try {
      const message = await api<ChatMessage>(`/api/conversations/${conversationId}/messages`, {
        json: { body: outgoing.body },
      });
      this.#updateThread(conversationId, (t) => ({
        ...t,
        outbox: t.outbox.filter((o) => o.tempId !== outgoing.tempId),
        messages: mergeMessages(t.messages, [message]),
      }));
      this.#afterMessage(message);
    } catch {
      this.#updateThread(conversationId, (t) => ({
        ...t,
        outbox: t.outbox.map((o) => (o.tempId === outgoing.tempId ? { ...o, failed: true } : o)),
      }));
    }
  }

  /** Hides one of the member's own messages. */
  async hide(conversationId: string, messageId: string): Promise<void> {
    const message = await api<ChatMessage>(`/api/conversations/${conversationId}/messages/${messageId}`, {
      method: "DELETE",
    });
    this.#applyMessage(message);
  }

  /**
   * Adds (`add = true`) or removes the member's reaction on a visible message.
   * Shown at once; the server's answer (the full list) then replaces it, and
   * a failure puts the previous reactions back.
   *
   * @throws ApiError when the server refuses, after restoring the previous state.
   */
  async setReaction(conversationId: string, messageId: string, key: ReactionKey, add: boolean): Promise<void> {
    const message = this.#state.threads[conversationId]?.messages.find((m) => m.id === messageId);
    if (!message || message.status !== "visible") return;
    const before = message.reactions;
    const meId = this.#state.me.id;
    this.#applyReactions(conversationId, messageId, add ? addMyReaction(before, key, meId) : removeMyReaction(before, key, meId));
    try {
      const response = await api<ReactionsResponse>(`/api/conversations/${conversationId}/messages/${messageId}/reactions`, {
        method: add ? "PUT" : "DELETE",
        json: { key },
      });
      this.#applyReactions(conversationId, messageId, response.reactions);
    } catch (error) {
      this.#applyReactions(conversationId, messageId, before);
      throw error;
    }
  }

  /** Tells the server the member has seen everything loaded in this thread. */
  markRead(conversationId: string): void {
    const newest = this.#state.threads[conversationId]?.messages.at(-1);
    if (!newest || this.#readSent.get(conversationId) === newest.id) return;
    this.#readSent.set(conversationId, newest.id);
    const summary = this.#state.conversations[conversationId];
    if (summary && summary.unreadCount > 0) this.#putSummary({ ...summary, unreadCount: 0 });
    // The optimistic zero above is only right for the main timeline: unread
    // replies in followed threads also count, so take the server's number.
    void api(`/api/conversations/${conversationId}/read`, { json: { messageId: newest.id } })
      .then(() => this.refreshConversation(conversationId))
      .catch(() => {
        this.#readSent.delete(conversationId);
      });
  }

  // -- conversations ---------------------------------------------------------

  /** Creates a group and returns its id. */
  async createGroup(input: { title: string; memberIds: string[]; agentMode: "mention" | "always" }): Promise<string> {
    const summary = await api<ConversationSummary>("/api/conversations", { json: input });
    this.#putSummary(summary);
    return summary.id;
  }

  /** Renames a group or changes its agent mode. */
  async updateConversation(id: string, input: { title?: string; agentMode?: "mention" | "always" }): Promise<void> {
    this.#putSummary(await api<ConversationSummary>(`/api/conversations/${id}`, { method: "PATCH", json: input }));
  }

  /** Adds members to a group. */
  async addMembers(id: string, userIds: string[]): Promise<void> {
    this.#putSummary(await api<ConversationSummary>(`/api/conversations/${id}/members`, { json: { userIds } }));
  }

  /** Removes a member from a group; removing yourself means leaving. */
  async removeMember(id: string, userId: string): Promise<void> {
    await api(`/api/conversations/${id}/members/${userId}`, { method: "DELETE" });
    await this.refreshConversation(id);
  }

  /** Mutes or unmutes push for a conversation. */
  async setMuted(id: string, muted: boolean): Promise<void> {
    await api(`/api/conversations/${id}/mute`, { method: "PUT", json: { muted } });
    const summary = this.#state.conversations[id];
    if (summary) this.#putSummary({ ...summary, muted });
  }

  // -- realtime --------------------------------------------------------------

  #onEvent(event: RealtimeEvent) {
    switch (event.type) {
      case "hello":
        // (Re)connected: fill in anything missed while disconnected.
        void this.refreshAll();
        return;
      case "message.created":
        // Thread replies belong to their thread, not the main timeline; the
        // root's summary arrives separately as `thread.updated`.
        if (event.message.parentMessageId) return;
        this.#dropEchoedOutgoing(event.message);
        this.#applyMessage(event.message);
        this.#afterMessage(event.message, true);
        return;
      case "message.updated":
        if (event.message.parentMessageId) return;
        this.#applyMessage(event.message);
        // A revealed agent reply can change unread counts; ask the server.
        void this.refreshConversation(event.message.conversationId).catch(() => {});
        if (this.#isViewing(event.message.conversationId)) this.markRead(event.message.conversationId);
        return;
      case "message.delta":
        this.#set((s) => ({
          streams: { ...s.streams, [event.messageId]: (s.streams[event.messageId] ?? "") + event.delta },
        }));
        return;
      case "agent.typing":
        // The indicator belongs to the main timeline. A thread turn's reply
        // lands in its thread, which this app can't show yet (PLAN.md §11
        // step 8), so its typing would point at a reply that never appears here.
        if (event.parentMessageId) return;
        this.#setTyping(event.conversationId, event.typing);
        return;
      case "conversation.updated":
        void this.refreshConversation(event.conversationId).catch(() => {});
        return;
      case "read":
        if (event.userId === this.#state.me.id) void this.refreshConversation(event.conversationId).catch(() => {});
        return;
      case "reaction.changed":
        this.#applyReactions(event.conversationId, event.messageId, event.reactions);
        return;
      case "thread.updated":
        this.#applyThreadSummary(event.conversationId, event.rootId, event.thread);
        // A reply in a followed thread can change the unread badge; ask the server.
        void this.refreshConversation(event.conversationId).catch(() => {});
        return;
      case "thread.read":
        // Read on another of my devices: unread counts changed.
        void this.refreshConversation(event.conversationId).catch(() => {});
        return;
    }
  }

  /** Replaces a loaded root message's thread summary (any status: removed roots keep their thread). */
  #applyThreadSummary(conversationId: string, rootId: string, summary: ThreadSummary | null) {
    const thread = this.#state.threads[conversationId];
    if (!thread?.messages.some((m) => m.id === rootId)) return;
    this.#putThread(conversationId, {
      ...thread,
      messages: thread.messages.map((m) => (m.id === rootId ? { ...m, thread: summary } : m)),
    });
  }

  /**
   * Replaces a loaded message's reactions with the server's full list. Only
   * visible messages carry reactions, so placeholders are left alone.
   */
  #applyReactions(conversationId: string, messageId: string, reactions: MessageReaction[]) {
    const thread = this.#state.threads[conversationId];
    const message = thread?.messages.find((m) => m.id === messageId);
    if (!thread || !message || message.status !== "visible") return;
    this.#putThread(conversationId, {
      ...thread,
      messages: thread.messages.map((m) => (m.id === messageId ? { ...m, reactions } : m)),
    });
  }

  /**
   * When our own message comes back over the WebSocket before the POST
   * response, drop the oldest in-flight copy so it doesn't show twice.
   */
  #dropEchoedOutgoing(message: ChatMessage) {
    if (message.senderUserId !== this.#state.me.id) return;
    const thread = this.#state.threads[message.conversationId];
    if (!thread || thread.messages.some((m) => m.id === message.id)) return;
    const index = thread.outbox.findIndex((o) => !o.failed);
    if (index === -1) return;
    this.#putThread(message.conversationId, { ...thread, outbox: thread.outbox.filter((_, i) => i !== index) });
  }

  /** Puts a message into its loaded thread and drops finished streams. */
  #applyMessage(message: ChatMessage) {
    const thread = this.#state.threads[message.conversationId];
    if (thread) this.#putThread(message.conversationId, { ...thread, messages: mergeMessages(thread.messages, [message]) });
    if (message.status !== "pending" && this.#state.streams[message.id] !== undefined) {
      this.#set((s) => {
        const { [message.id]: _done, ...streams } = s.streams;
        return { streams };
      });
    }
    const summary = this.#state.conversations[message.conversationId];
    if (summary?.lastMessage?.id === message.id) this.#putSummary({ ...summary, lastMessage: message });
  }

  /** Updates the conversation preview and unread count after a new message. */
  #afterMessage(message: ChatMessage, fromRealtime = false) {
    const summary = this.#state.conversations[message.conversationId];
    if (!summary) {
      void this.refreshConversation(message.conversationId).catch(() => {});
      return;
    }
    const fromOther = message.senderUserId !== this.#state.me.id;
    const viewing = this.#isViewing(message.conversationId);
    const newer = !summary.lastMessage || message.id >= summary.lastMessage.id;
    this.#putSummary({
      ...summary,
      lastMessage: newer ? message : summary.lastMessage,
      lastMessageAt: newer ? message.createdAt : summary.lastMessageAt,
      unreadCount:
        fromRealtime && fromOther && !viewing && message.status === "visible" ? summary.unreadCount + 1 : summary.unreadCount,
    });
    if (viewing) this.markRead(message.conversationId);
  }

  #setTyping(conversationId: string, typing: boolean) {
    const timer = this.#typingTimers.get(conversationId);
    if (timer) clearTimeout(timer);
    if (typing) {
      this.#typingTimers.set(
        conversationId,
        setTimeout(() => this.#setTyping(conversationId, false), TYPING_TIMEOUT_MS),
      );
    }
    this.#set((s) => ({ typing: { ...s.typing, [conversationId]: typing } }));
  }

  #isViewing(conversationId: string): boolean {
    return this.#viewing === conversationId && document.visibilityState === "visible";
  }

  #putSummary(summary: ConversationSummary) {
    this.#set((s) => ({ conversations: { ...s.conversations, [summary.id]: summary } }));
  }

  #putThread(id: string, thread: Thread) {
    this.#set((s) => ({ threads: { ...s.threads, [id]: thread } }));
  }

  #updateThread(id: string, update: (thread: Thread) => Thread) {
    this.#putThread(id, update(this.#state.threads[id] ?? emptyThread("loading")));
  }
}

/** A thread with nothing loaded yet. */
function emptyThread(status: Thread["status"]): Thread {
  return { messages: [], outbox: [], nextCursor: null, status, loadingOlder: false };
}

/**
 * Merges two message lists by id (later wins), sorted oldest first. UUIDv7
 * ids sort by time as plain strings.
 */
function mergeMessages(a: readonly ChatMessage[], b: readonly ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of a) byId.set(message.id, message);
  for (const message of b) byId.set(message.id, message);
  return [...byId.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}
