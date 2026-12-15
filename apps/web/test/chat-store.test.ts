/**
 * ChatStore (src/lib/chat-store.ts) with reply threads and reactions
 * (PLAN.md §11): realtime events land in the right list (main timeline or
 * thread), typing is keyed by where the agent answers, reactions update every
 * loaded copy of a message, sends go to the right place, and follow state
 * comes from the server.
 *
 * The WebSocket client is replaced by a stub that hands the test its event
 * callback, and `fetch` by a router over canned responses.
 */
import type { ChatMessage, MeResponse, MessagePage, RealtimeEvent, ThreadPage } from "@family-ai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The store's realtime event handler, captured from the stubbed client. */
let emit: (event: RealtimeEvent) => void = () => {};

vi.mock("../src/lib/realtime.ts", () => ({
  RealtimeClient: class {
    constructor(handlers: { onEvent: (event: RealtimeEvent) => void }) {
      emit = handlers.onEvent;
    }
    start() {}
    stop() {}
    setViewing() {}
  },
}));

const { ChatStore } = await import("../src/lib/chat-store.ts");

const ME = "0193b1d2-0000-7000-8000-00000000000a";
const MOM = "0193b1d2-0000-7000-8000-00000000000b";
const CONVERSATION = "0193b1d2-0000-7000-8000-0000000000c1";
const ROOT = "0193b1d2-0000-7000-8000-000000000101";
const OTHER_TOP = "0193b1d2-0000-7000-8000-000000000102";
const REPLY = "0193b1d2-0000-7000-8000-000000000103";

/** A visible message with sensible defaults. */
function message(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    conversationId: CONVERSATION,
    senderKind: "user",
    senderUserId: MOM,
    turnId: null,
    parentMessageId: null,
    status: "visible",
    body: `body of ${id}`,
    mentions: [],
    attachments: [],
    reactions: [],
    thread: null,
    createdAt: "2026-12-15T10:00:00Z",
    editedAt: null,
    ...overrides,
  };
}

/** Canned responses by "METHOD path"; requests are recorded. */
let routes: Record<string, unknown>;
let requests: { method: string; path: string; body: unknown }[];

beforeEach(() => {
  requests = [];
  routes = {
    [`GET /api/conversations/${CONVERSATION}/messages`]: {
      messages: [message(ROOT), message(OTHER_TOP)],
      followedThreads: [{ rootId: ROOT, muted: false, unreadCount: 2 }],
      nextCursor: null,
    } satisfies MessagePage,
    [`GET /api/conversations/${CONVERSATION}/messages/${ROOT}/replies`]: {
      root: message(ROOT),
      replies: [message(REPLY, { parentMessageId: ROOT })],
      follow: { rootId: ROOT, muted: false, unreadCount: 0 },
      nextCursor: null,
    } satisfies ThreadPage,
  };
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("fetch", async (path: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? "GET";
    const key = `${method} ${path.split("?")[0]}`;
    requests.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const body = routes[key];
    if (body === undefined) return new Response(JSON.stringify({ message: `no route ${key}` }), { status: 500 });
    return new Response(JSON.stringify(body), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A store with the conversation's main timeline and the root's thread loaded. */
async function loadedStore() {
  const store = new ChatStore({ id: ME } as MeResponse, () => {});
  await store.loadNewest(CONVERSATION);
  await store.loadNewestReplies({ conversationId: CONVERSATION, rootId: ROOT });
  return store;
}

describe("ChatStore with threads", () => {
  it("keeps replies out of the main timeline and in their thread", async () => {
    const store = await loadedStore();
    const reply = message("0193b1d2-0000-7000-8000-000000000104", { parentMessageId: ROOT });
    emit({ type: "message.created", message: reply });

    const state = store.getState();
    expect(state.histories[CONVERSATION]?.messages.map((m) => m.id)).toEqual([ROOT, OTHER_TOP]);
    expect(state.replyThreads[ROOT]?.replies.map((m) => m.id)).toEqual([REPLY, reply.id]);
  });

  it("records follow state from pages, including roots that aren't followed", async () => {
    const store = await loadedStore();
    // The thread page's follow (unread 0) replaced the timeline page's (unread 2).
    expect(store.getState().follows[ROOT]).toEqual({ rootId: ROOT, muted: false, unreadCount: 0 });
    expect(store.getState().follows[OTHER_TOP]).toBeUndefined();
  });

  it("keys typing by thread root for thread turns and by conversation otherwise", async () => {
    const store = await loadedStore();
    emit({ type: "agent.typing", conversationId: CONVERSATION, parentMessageId: ROOT, typing: true });
    expect(store.getState().typing).toEqual({ [ROOT]: true });
    emit({ type: "agent.typing", conversationId: CONVERSATION, parentMessageId: null, typing: true });
    expect(store.getState().typing).toEqual({ [ROOT]: true, [CONVERSATION]: true });
    store.stop();
  });

  it("updates every loaded copy of a root: summary, reactions and status", async () => {
    const store = await loadedStore();
    const summary = { replyCount: 2, lastReplyAt: "2026-12-15T10:05:00Z", replierIds: [MOM], agentReplied: true };
    emit({ type: "thread.updated", conversationId: CONVERSATION, rootId: ROOT, thread: summary });
    const reactions = [{ key: { kind: "unicode" as const, emoji: "🎉" as const }, userIds: [MOM] }];
    emit({ type: "reaction.changed", conversationId: CONVERSATION, messageId: ROOT, reactions });

    const state = store.getState();
    const inTimeline = state.histories[CONVERSATION]?.messages.find((m) => m.id === ROOT);
    expect(inTimeline).toMatchObject({ thread: summary, reactions });
    expect(state.replyThreads[ROOT]?.root).toMatchObject({ thread: summary, reactions });

    // The root is removed: the thread screen's copy shows the placeholder too.
    emit({ type: "message.updated", message: message(ROOT, { status: "deleted", body: null, thread: summary }) });
    expect(store.getState().replyThreads[ROOT]?.root?.status).toBe("deleted");
  });

  it("applies a reaction to a reply at once, then takes the server's list", async () => {
    const store = await loadedStore();
    const thumbs = { kind: "unicode" as const, emoji: "👍" as const };
    routes[`PUT /api/conversations/${CONVERSATION}/messages/${REPLY}/reactions`] = {
      reactions: [{ key: thumbs, userIds: [MOM, ME] }],
    };
    const done = store.setReaction(CONVERSATION, REPLY, thumbs, true);
    expect(store.getState().replyThreads[ROOT]?.replies[0]?.reactions).toEqual([{ key: thumbs, userIds: [ME] }]);
    await done;
    expect(store.getState().replyThreads[ROOT]?.replies[0]?.reactions).toEqual([{ key: thumbs, userIds: [MOM, ME] }]);
  });

  it("puts the previous reactions back when the server refuses", async () => {
    const store = await loadedStore();
    const thumbs = { kind: "unicode" as const, emoji: "👍" as const };
    await expect(store.setReaction(CONVERSATION, ROOT, thumbs, true)).rejects.toThrow();
    expect(store.getState().histories[CONVERSATION]?.messages[0]?.reactions).toEqual([]);
  });

  it("posts a thread reply with its root and files it in the thread", async () => {
    const store = await loadedStore();
    const posted = message("0193b1d2-0000-7000-8000-000000000105", { parentMessageId: ROOT, senderUserId: ME });
    routes[`POST /api/conversations/${CONVERSATION}/messages`] = posted;
    await store.send({ conversationId: CONVERSATION, rootId: ROOT }, "count me in");

    expect(requests.find((r) => r.method === "POST")?.body).toEqual({ body: "count me in", parentMessageId: ROOT });
    const thread = store.getState().replyThreads[ROOT];
    expect(thread?.outbox).toEqual([]);
    expect(thread?.replies.at(-1)?.id).toBe(posted.id);
    expect(store.getState().histories[CONVERSATION]?.messages.map((m) => m.id)).toEqual([ROOT, OTHER_TOP]);
  });

  it("marks a followed thread read when a reply arrives while it is on screen", async () => {
    const store = await loadedStore();
    routes[`POST /api/conversations/${CONVERSATION}/messages/${ROOT}/replies/read`] = {};
    routes[`GET /api/conversations/${CONVERSATION}`] = { id: CONVERSATION };
    store.setViewing({ conversationId: CONVERSATION, rootId: ROOT });
    const reply = message("0193b1d2-0000-7000-8000-000000000106", { parentMessageId: ROOT });
    emit({ type: "message.created", message: reply });

    const read = requests.find((r) => r.path.endsWith("/replies/read"));
    expect(read?.body).toEqual({ messageId: reply.id });
    // The main timeline was not marked read: it isn't on screen.
    expect(requests.some((r) => r.path === `/api/conversations/${CONVERSATION}/read`)).toBe(false);
  });
});
