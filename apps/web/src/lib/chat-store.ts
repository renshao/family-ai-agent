/**
 * Client-side chat state: the family directory, the member's conversations,
 * loaded main-timeline histories and reply threads, optimistic sends and
 * reactions, streamed agent text and typing indicators, kept current by the
 * WebSocket.
 *
 * The server is the source of truth. Realtime events are applied as they
 * arrive, and after every (re)connect the store refetches, so anything missed
 * while the phone was asleep is filled in.
 *
 * Two kinds of message list are kept apart, as on the server (PLAN.md §11):
 * a conversation's main timeline ({@link History}, top-level messages only)
 * and a reply thread ({@link ReplyThread}, one root and its replies).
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
  ThreadFollow,
  ThreadPage,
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

/** Loaded main timeline of one conversation (top-level messages; replies live in {@link ReplyThread}). */
export type History = {
  /** Confirmed top-level messages, oldest first (sorted by time-ordered id). */
  messages: ChatMessage[];
  /** Top-level messages still being sent by this device. */
  outbox: OutgoingMessage[];
  /** Cursor for older history, or null when everything is loaded. */
  nextCursor: string | null;
  /** Load state of the newest page. */
  status: "loading" | "ready" | "error";
  /** Whether an older page is being fetched. */
  loadingOlder: boolean;
};

/** Loaded reply thread: its root and replies. */
export type ReplyThread = {
  /** Conversation the thread is in. */
  conversationId: string;
  /** The root message (a placeholder if it was removed), or null until the first load. */
  root: ChatMessage | null;
  /** Confirmed replies, oldest first. */
  replies: ChatMessage[];
  /** Replies still being sent by this device. */
  outbox: OutgoingMessage[];
  /** Cursor for older replies, or null when everything is loaded. */
  nextCursor: string | null;
  /** Load state of the newest page. */
  status: "loading" | "ready" | "error";
  /** Whether an older page is being fetched. */
  loadingOlder: boolean;
};

/** Where a message is posted: a conversation's main timeline, or a thread in it. */
export type PostTarget = {
  /** The conversation. */
  conversationId: string;
  /** The thread's root message, or null for the main timeline. */
  rootId: string | null;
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
  /** Loaded main timelines by conversation id. */
  histories: Record<string, History>;
  /** Loaded reply threads by root message id. */
  replyThreads: Record<string, ReplyThread>;
  /**
   * The member's follow state for threads they follow, by root message id,
   * as far as it is known from loaded pages. A root on a loaded page without
   * an entry is a thread the member doesn't follow.
   */
  follows: Record<string, ThreadFollow>;
  /** Agent reply text streamed so far, by (pending) message id. */
  streams: Record<string, string>;
  /**
   * Where the agent is currently working on a reply: keyed by conversation
   * id for the main timeline, or by root message id for a thread (both are
   * UUIDs, so they never collide).
   */
  typing: Record<string, boolean>;
  /** WebSocket state. */
  connection: RealtimeStatus;
};

/** Holds {@link ChatState} and every action that changes it. */
export class ChatStore {
  #state: ChatState;
  readonly #listeners = new Set<() => void>();
  readonly #realtime: RealtimeClient;
  /** What is on screen (and visible): its new messages are marked read at once. */
  #viewing: PostTarget | null = null;
  /** Newest message id we told the server we read, per conversation (avoids repeat calls). */
  readonly #readSent = new Map<string, string>();
  /** Newest reply id we told the server we read, per thread root. */
  readonly #threadReadSent = new Map<string, string>();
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
      histories: {},
      replyThreads: {},
      follows: {},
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

  /** Reloads the directory, the conversation list, and the newest page of every open history and thread. */
  async refreshAll(): Promise<void> {
    await Promise.all([
      this.loadDirectory(),
      this.loadConversations(),
      ...Object.keys(this.#state.histories).map((id) => this.loadNewest(id)),
      ...Object.entries(this.#state.replyThreads).map(([rootId, thread]) =>
        this.loadNewestReplies({ conversationId: thread.conversationId, rootId }),
      ),
    ]).catch((error: unknown) => console.warn("Refresh failed.", error));
  }

  /**
   * Marks what is on screen: a conversation's main timeline, one of its
   * threads, or nothing (null). The server is told the conversation either
   * way, so it skips push notifications for it.
   */
  setViewing(target: PostTarget | null): void {
    this.#viewing = target;
    this.#realtime.setViewing(target?.conversationId ?? null);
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
          const { [id]: _history, ...histories } = s.histories;
          const replyThreads = Object.fromEntries(
            Object.entries(s.replyThreads).filter(([, thread]) => thread.conversationId !== id),
          );
          return { conversations, histories, replyThreads };
        });
        return;
      }
      throw error;
    }
  }

  /** Loads a conversation's main timeline the first time it is opened. */
  openHistory(id: string): void {
    if (!this.#state.histories[id]) void this.loadNewest(id);
  }

  /** Fetches the newest page of a conversation's main timeline and merges it in. */
  async loadNewest(id: string): Promise<void> {
    if (!this.#state.histories[id]) this.#putHistory(id, emptyHistory("loading"));
    try {
      const page = await api<MessagePage>(`/api/conversations/${id}/messages`);
      const current = this.#state.histories[id];
      const known = current?.messages ?? [];
      const newestKnown = known.at(-1)?.id;
      const oldestFetched = page.messages[0]?.id;
      // If more arrived than one page holds, there is a gap: start over from this page.
      const gap = newestKnown !== undefined && oldestFetched !== undefined && page.nextCursor !== null && oldestFetched > newestKnown;
      this.#putHistory(id, {
        ...(current ?? emptyHistory("ready")),
        messages: gap ? page.messages : mergeMessages(known, page.messages),
        nextCursor: gap || known.length === 0 ? page.nextCursor : (current?.nextCursor ?? null),
        status: "ready",
      });
      this.#putFollows(page.messages, page.followedThreads);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return this.refreshConversation(id);
      this.#putHistory(id, { ...(this.#state.histories[id] ?? emptyHistory("error")), status: "error" });
    }
  }

  /** Fetches the next older page of a conversation's main timeline. */
  async loadOlder(id: string): Promise<void> {
    const history = this.#state.histories[id];
    if (!history?.nextCursor || history.loadingOlder) return;
    this.#putHistory(id, { ...history, loadingOlder: true });
    try {
      const page = await api<MessagePage>(`/api/conversations/${id}/messages?before=${history.nextCursor}`);
      const latest = this.#state.histories[id] ?? history;
      this.#putHistory(id, {
        ...latest,
        messages: mergeMessages(page.messages, latest.messages),
        nextCursor: page.nextCursor,
        loadingOlder: false,
      });
      this.#putFollows(page.messages, page.followedThreads);
    } catch {
      this.#putHistory(id, { ...(this.#state.histories[id] ?? history), loadingOlder: false });
    }
  }

  /** Loads a reply thread the first time it is opened. */
  openReplyThread(target: { conversationId: string; rootId: string }): void {
    if (!this.#state.replyThreads[target.rootId]) void this.loadNewestReplies(target);
  }

  /** Fetches a thread's root and newest page of replies and merges them in. */
  async loadNewestReplies(target: { conversationId: string; rootId: string }): Promise<void> {
    const { conversationId, rootId } = target;
    if (!this.#state.replyThreads[rootId]) this.#putReplyThread(rootId, emptyReplyThread(conversationId, "loading"));
    try {
      const page = await api<ThreadPage>(`/api/conversations/${conversationId}/messages/${rootId}/replies`);
      const current = this.#state.replyThreads[rootId] ?? emptyReplyThread(conversationId, "ready");
      const newestKnown = current.replies.at(-1)?.id;
      const oldestFetched = page.replies[0]?.id;
      // Same gap rule as the main timeline.
      const gap = newestKnown !== undefined && oldestFetched !== undefined && page.nextCursor !== null && oldestFetched > newestKnown;
      this.#putReplyThread(rootId, {
        ...current,
        root: page.root,
        replies: gap ? page.replies : mergeMessages(current.replies, page.replies),
        nextCursor: gap || current.replies.length === 0 ? page.nextCursor : current.nextCursor,
        status: "ready",
      });
      this.#putFollow(rootId, page.follow);
    } catch (error) {
      // 404: the thread (or the conversation) is gone for this member.
      if (error instanceof ApiError && error.status === 404) void this.refreshConversation(conversationId).catch(() => {});
      const current = this.#state.replyThreads[rootId] ?? emptyReplyThread(conversationId, "error");
      this.#putReplyThread(rootId, { ...current, status: "error" });
    }
  }

  /** Fetches the next older page of a thread's replies. */
  async loadOlderReplies(rootId: string): Promise<void> {
    const thread = this.#state.replyThreads[rootId];
    if (!thread?.nextCursor || thread.loadingOlder) return;
    this.#putReplyThread(rootId, { ...thread, loadingOlder: true });
    try {
      const page = await api<ThreadPage>(
        `/api/conversations/${thread.conversationId}/messages/${rootId}/replies?before=${thread.nextCursor}`,
      );
      const latest = this.#state.replyThreads[rootId] ?? thread;
      this.#putReplyThread(rootId, {
        ...latest,
        replies: mergeMessages(page.replies, latest.replies),
        nextCursor: page.nextCursor,
        loadingOlder: false,
      });
    } catch {
      this.#putReplyThread(rootId, { ...(this.#state.replyThreads[rootId] ?? thread), loadingOlder: false });
    }
  }

  // -- messages --------------------------------------------------------------

  /** Sends a message (a thread reply when `target.rootId` is set), showing it at once and confirming it when the server answers. */
  async send(target: PostTarget, body: string): Promise<void> {
    const outgoing: OutgoingMessage = {
      tempId: `temp-${crypto.randomUUID()}`,
      body,
      createdAt: new Date().toISOString(),
      failed: false,
    };
    this.#updateOutbox(target, (outbox) => [...outbox, outgoing]);
    await this.#deliver(target, outgoing);
  }

  /** Retries a failed send. */
  async retry(target: PostTarget, tempId: string): Promise<void> {
    const outgoing = this.#outboxOf(target).find((o) => o.tempId === tempId);
    if (!outgoing) return;
    this.#updateOutbox(target, (outbox) => outbox.map((o) => (o.tempId === tempId ? { ...o, failed: false } : o)));
    await this.#deliver(target, outgoing);
  }

  /** Drops a failed send. */
  discard(target: PostTarget, tempId: string): void {
    this.#updateOutbox(target, (outbox) => outbox.filter((o) => o.tempId !== tempId));
  }

  async #deliver(target: PostTarget, outgoing: OutgoingMessage) {
    try {
      const message = await api<ChatMessage>(`/api/conversations/${target.conversationId}/messages`, {
        json: { body: outgoing.body, ...(target.rootId ? { parentMessageId: target.rootId } : {}) },
      });
      this.#updateOutbox(target, (outbox) => outbox.filter((o) => o.tempId !== outgoing.tempId));
      this.#applyMessage(message);
      if (target.rootId) {
        // Replying makes me follow the thread (server rule); pick up the new state.
        void this.#refreshFollow({ conversationId: target.conversationId, rootId: target.rootId });
      } else {
        this.#afterMessage(message);
      }
    } catch {
      this.#updateOutbox(target, (outbox) => outbox.map((o) => (o.tempId === outgoing.tempId ? { ...o, failed: true } : o)));
    }
  }

  /** Hides one of the member's own messages (top-level or reply). */
  async hide(conversationId: string, messageId: string): Promise<void> {
    const message = await api<ChatMessage>(`/api/conversations/${conversationId}/messages/${messageId}`, {
      method: "DELETE",
    });
    this.#applyMessage(message);
  }

  /** Tells the server the member has seen everything loaded in this conversation's main timeline. */
  markRead(conversationId: string): void {
    const newest = this.#state.histories[conversationId]?.messages.at(-1);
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

  /**
   * Tells the server the member has seen every loaded reply in a thread. Only
   * followers have a read marker (reading doesn't make you follow), so this
   * does nothing for a thread the member doesn't follow.
   */
  markThreadRead(rootId: string): void {
    const thread = this.#state.replyThreads[rootId];
    const follow = this.#state.follows[rootId];
    const newest = thread?.replies.at(-1);
    if (!thread || !follow || !newest || this.#threadReadSent.get(rootId) === newest.id) return;
    this.#threadReadSent.set(rootId, newest.id);
    if (follow.unreadCount > 0) this.#putFollow(rootId, { ...follow, unreadCount: 0 });
    void api(`/api/conversations/${thread.conversationId}/messages/${rootId}/replies/read`, {
      json: { messageId: newest.id },
    })
      // The conversation's unread count includes followed threads.
      .then(() => this.refreshConversation(thread.conversationId))
      .catch(() => {
        this.#threadReadSent.delete(rootId);
      });
  }

  /** Mutes or unmutes a thread for the member (muting a thread they don't follow creates a muted follow). */
  async setThreadMuted(target: { conversationId: string; rootId: string }, muted: boolean): Promise<void> {
    const follow = await api<ThreadFollow>(
      `/api/conversations/${target.conversationId}/messages/${target.rootId}/replies/mute`,
      { method: "PUT", json: { muted } },
    );
    this.#putFollow(target.rootId, follow);
    void this.refreshConversation(target.conversationId).catch(() => {});
  }

  /**
   * Adds (`add = true`) or removes the member's reaction on a visible message.
   * Shown at once; the server's answer (the full list) then replaces it, and
   * a failure puts the previous reactions back.
   *
   * @throws ApiError when the server refuses, after restoring the previous state.
   */
  async setReaction(conversationId: string, messageId: string, key: ReactionKey, add: boolean): Promise<void> {
    const message = this.#findMessage(conversationId, messageId);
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
      case "message.created": {
        const message = event.message;
        this.#dropEchoedOutgoing(message);
        this.#applyMessage(message);
        if (message.parentMessageId) {
          // A reply: the root's summary and the follow state arrive with
          // `thread.updated`; here only mark it read if the thread is open.
          if (this.#isViewingThread(message.parentMessageId)) this.markThreadRead(message.parentMessageId);
        } else {
          this.#afterMessage(message, true);
        }
        return;
      }
      case "message.updated": {
        const message = event.message;
        this.#applyMessage(message);
        if (message.parentMessageId) {
          if (this.#isViewingThread(message.parentMessageId)) this.markThreadRead(message.parentMessageId);
          return;
        }
        // A revealed agent reply can change unread counts; ask the server.
        void this.refreshConversation(message.conversationId).catch(() => {});
        if (this.#isViewingHistory(message.conversationId)) this.markRead(message.conversationId);
        return;
      }
      case "message.delta":
        this.#set((s) => ({
          streams: { ...s.streams, [event.messageId]: (s.streams[event.messageId] ?? "") + event.delta },
        }));
        return;
      case "agent.typing":
        // A thread turn's indicator belongs to its thread, not the main timeline.
        this.#setTyping(event.parentMessageId ?? event.conversationId, event.typing);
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
        this.#applyThreadSummary(event.rootId, event.thread);
        // A reply in a followed thread can change the unread badges; ask the server.
        void this.refreshConversation(event.conversationId).catch(() => {});
        this.#refreshFollowIfShown({ conversationId: event.conversationId, rootId: event.rootId });
        return;
      case "thread.read":
        // Read on another of my devices: unread counts changed.
        void this.refreshConversation(event.conversationId).catch(() => {});
        this.#refreshFollowIfShown({ conversationId: event.conversationId, rootId: event.rootId });
        return;
    }
  }

  /**
   * Refetches the member's follow state for a thread whose root is loaded
   * somewhere (main timeline or thread screen), so its unread badge stays
   * right. Following follows server rules (posting the root, replying, being
   * @mentioned), so asking beats guessing.
   */
  #refreshFollowIfShown(target: { conversationId: string; rootId: string }) {
    const shown =
      this.#state.replyThreads[target.rootId] !== undefined ||
      this.#state.histories[target.conversationId]?.messages.some((m) => m.id === target.rootId);
    if (shown) void this.#refreshFollow(target);
  }

  /** Fetches a thread's follow state (a one-reply page is the cheapest read that carries it). */
  async #refreshFollow(target: { conversationId: string; rootId: string }): Promise<void> {
    try {
      const page = await api<ThreadPage>(
        `/api/conversations/${target.conversationId}/messages/${target.rootId}/replies?limit=1`,
      );
      this.#putFollow(target.rootId, page.follow);
      if (this.#isViewingThread(target.rootId)) this.markThreadRead(target.rootId);
    } catch {
      // Best effort: the next refresh corrects it.
    }
  }

  /** Replaces a root message's thread summary wherever the root is loaded (any status: removed roots keep their thread). */
  #applyThreadSummary(rootId: string, summary: ThreadSummary | null) {
    this.#mapMessage(rootId, (m) => ({ ...m, thread: summary }));
  }

  /**
   * Replaces a loaded message's reactions with the server's full list. Only
   * visible messages carry reactions, so placeholders are left alone.
   */
  #applyReactions(conversationId: string, messageId: string, reactions: MessageReaction[]) {
    this.#mapMessage(messageId, (m) => (m.conversationId === conversationId && m.status === "visible" ? { ...m, reactions } : m));
  }

  /**
   * When our own message comes back over the WebSocket before the POST
   * response, drop the oldest in-flight copy so it doesn't show twice.
   */
  #dropEchoedOutgoing(message: ChatMessage) {
    if (message.senderUserId !== this.#state.me.id) return;
    const target = { conversationId: message.conversationId, rootId: message.parentMessageId };
    const known = target.rootId
      ? this.#state.replyThreads[target.rootId]?.replies
      : this.#state.histories[target.conversationId]?.messages;
    if (!known || known.some((m) => m.id === message.id)) return;
    const outbox = this.#outboxOf(target);
    const index = outbox.findIndex((o) => !o.failed);
    if (index === -1) return;
    this.#updateOutbox(target, (current) => current.filter((_, i) => i !== index));
  }

  /**
   * Puts a message where it belongs (its conversation's main timeline, or its
   * thread), refreshes the root copy on a thread screen, and drops finished streams.
   */
  #applyMessage(message: ChatMessage) {
    if (message.parentMessageId) {
      const thread = this.#state.replyThreads[message.parentMessageId];
      if (thread) {
        this.#putReplyThread(message.parentMessageId, { ...thread, replies: mergeMessages(thread.replies, [message]) });
      }
    } else {
      const history = this.#state.histories[message.conversationId];
      if (history) this.#putHistory(message.conversationId, { ...history, messages: mergeMessages(history.messages, [message]) });
      // The same message may be open as a thread's root.
      const thread = this.#state.replyThreads[message.id];
      if (thread) this.#putReplyThread(message.id, { ...thread, root: message });
      const summary = this.#state.conversations[message.conversationId];
      if (summary?.lastMessage?.id === message.id) this.#putSummary({ ...summary, lastMessage: message });
    }
    if (message.status !== "pending" && this.#state.streams[message.id] !== undefined) {
      this.#set((s) => {
        const { [message.id]: _done, ...streams } = s.streams;
        return { streams };
      });
    }
  }

  /** Updates the conversation preview and unread count after a new top-level message. */
  #afterMessage(message: ChatMessage, fromRealtime = false) {
    const summary = this.#state.conversations[message.conversationId];
    if (!summary) {
      void this.refreshConversation(message.conversationId).catch(() => {});
      return;
    }
    const fromOther = message.senderUserId !== this.#state.me.id;
    const viewing = this.#isViewingHistory(message.conversationId);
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

  #setTyping(key: string, typing: boolean) {
    const timer = this.#typingTimers.get(key);
    if (timer) clearTimeout(timer);
    if (typing) {
      this.#typingTimers.set(
        key,
        setTimeout(() => this.#setTyping(key, false), TYPING_TIMEOUT_MS),
      );
    }
    this.#set((s) => ({ typing: { ...s.typing, [key]: typing } }));
  }

  /** Whether this conversation's main timeline is on screen right now. */
  #isViewingHistory(conversationId: string): boolean {
    return (
      this.#viewing?.conversationId === conversationId &&
      this.#viewing.rootId === null &&
      document.visibilityState === "visible"
    );
  }

  /** Whether this thread is on screen right now. */
  #isViewingThread(rootId: string): boolean {
    return this.#viewing?.rootId === rootId && document.visibilityState === "visible";
  }

  // -- state helpers ---------------------------------------------------------

  /** A loaded message by id, from the conversation's main timeline or any of its open threads. */
  #findMessage(conversationId: string, messageId: string): ChatMessage | undefined {
    const inHistory = this.#state.histories[conversationId]?.messages.find((m) => m.id === messageId);
    if (inHistory) return inHistory;
    for (const thread of Object.values(this.#state.replyThreads)) {
      if (thread.conversationId !== conversationId) continue;
      if (thread.root?.id === messageId) return thread.root;
      const reply = thread.replies.find((m) => m.id === messageId);
      if (reply) return reply;
    }
    return undefined;
  }

  /** Applies `update` to every loaded copy of a message (main timeline, thread root, thread reply). */
  #mapMessage(messageId: string, update: (message: ChatMessage) => ChatMessage) {
    this.#set((s) => {
      const histories = { ...s.histories };
      for (const [id, history] of Object.entries(s.histories)) {
        if (history.messages.some((m) => m.id === messageId)) {
          histories[id] = { ...history, messages: history.messages.map((m) => (m.id === messageId ? update(m) : m)) };
        }
      }
      const replyThreads = { ...s.replyThreads };
      for (const [rootId, thread] of Object.entries(s.replyThreads)) {
        const rootHit = thread.root?.id === messageId;
        const replyHit = thread.replies.some((m) => m.id === messageId);
        if (!rootHit && !replyHit) continue;
        replyThreads[rootId] = {
          ...thread,
          root: rootHit && thread.root ? update(thread.root) : thread.root,
          replies: replyHit ? thread.replies.map((m) => (m.id === messageId ? update(m) : m)) : thread.replies,
        };
      }
      return { histories, replyThreads };
    });
  }

  /** The outbox of a main timeline or thread. */
  #outboxOf(target: PostTarget): OutgoingMessage[] {
    return target.rootId
      ? (this.#state.replyThreads[target.rootId]?.outbox ?? [])
      : (this.#state.histories[target.conversationId]?.outbox ?? []);
  }

  /** Changes the outbox of a main timeline or thread. */
  #updateOutbox(target: PostTarget, update: (outbox: OutgoingMessage[]) => OutgoingMessage[]) {
    if (target.rootId) {
      const thread = this.#state.replyThreads[target.rootId] ?? emptyReplyThread(target.conversationId, "loading");
      this.#putReplyThread(target.rootId, { ...thread, outbox: update(thread.outbox) });
    } else {
      const history = this.#state.histories[target.conversationId] ?? emptyHistory("loading");
      this.#putHistory(target.conversationId, { ...history, outbox: update(history.outbox) });
    }
  }

  /**
   * Records the follow state for the roots on a main-timeline page: the
   * server lists only followed threads, so a root without an entry is one
   * the member doesn't follow.
   */
  #putFollows(messages: readonly ChatMessage[], followed: readonly ThreadFollow[]) {
    this.#set((s) => {
      const follows = { ...s.follows };
      for (const message of messages) delete follows[message.id];
      for (const follow of followed) follows[follow.rootId] = follow;
      return { follows };
    });
  }

  /** Records one thread's follow state (null: not following). */
  #putFollow(rootId: string, follow: ThreadFollow | null) {
    this.#set((s) => {
      const { [rootId]: _old, ...follows } = s.follows;
      return { follows: follow ? { ...follows, [rootId]: follow } : follows };
    });
  }

  #putSummary(summary: ConversationSummary) {
    this.#set((s) => ({ conversations: { ...s.conversations, [summary.id]: summary } }));
  }

  #putHistory(id: string, history: History) {
    this.#set((s) => ({ histories: { ...s.histories, [id]: history } }));
  }

  #putReplyThread(rootId: string, thread: ReplyThread) {
    this.#set((s) => ({ replyThreads: { ...s.replyThreads, [rootId]: thread } }));
  }
}

/** A main timeline with nothing loaded yet. */
function emptyHistory(status: History["status"]): History {
  return { messages: [], outbox: [], nextCursor: null, status, loadingOlder: false };
}

/** A reply thread with nothing loaded yet. */
function emptyReplyThread(conversationId: string, status: ReplyThread["status"]): ReplyThread {
  return { conversationId, root: null, replies: [], outbox: [], nextCursor: null, status, loadingOlder: false };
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
