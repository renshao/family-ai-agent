/**
 * WebSocket client for `/api/ws`: connects with the session cookie (same
 * origin), reconnects with backoff, reconnects at once when the app comes back
 * to the foreground or the network returns (iOS drops sockets in the
 * background), and reports which conversation is on screen so the server can
 * skip push notifications for it.
 */
import { RealtimeEvent } from "@family-ai/shared";

/** Close code the server uses when the session has ended (see ws-server.ts). */
const CLOSE_UNAUTHORIZED = 4001;

/** First reconnect delay, doubled after each failure up to {@link MAX_RETRY_MS}. */
const FIRST_RETRY_MS = 1_000;

/** Longest wait between reconnect attempts. */
const MAX_RETRY_MS = 30_000;

/** Connection state, for a small "connecting…" indicator. */
export type RealtimeStatus = "connecting" | "open" | "closed";

/** Callbacks for {@link RealtimeClient}. */
export type RealtimeHandlers = {
  /** Every valid event from the server, including `hello` after each (re)connect. */
  onEvent: (event: RealtimeEvent) => void;
  /** Connection state changes. */
  onStatus: (status: RealtimeStatus) => void;
  /** The server closed the socket because the session ended (signed out or suspended). */
  onUnauthorized: () => void;
};

/** A self-healing WebSocket connection to the chat server. */
export class RealtimeClient {
  readonly #handlers: RealtimeHandlers;
  #socket: WebSocket | null = null;
  #retryMs = FIRST_RETRY_MS;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = true;
  /** Conversation on screen, re-sent after every reconnect. */
  #viewing: string | null = null;

  /** @param handlers Event, status and session-ended callbacks. */
  constructor(handlers: RealtimeHandlers) {
    this.#handlers = handlers;
  }

  /** Connects, and keeps reconnecting until {@link stop}. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    document.addEventListener("visibilitychange", this.#onVisibility);
    window.addEventListener("online", this.#reconnectNow);
    this.#connect();
  }

  /** Disconnects for good (e.g. on sign-out). */
  stop(): void {
    this.#stopped = true;
    document.removeEventListener("visibilitychange", this.#onVisibility);
    window.removeEventListener("online", this.#reconnectNow);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#socket?.close();
    this.#socket = null;
  }

  /** Tells the server which conversation is on screen (null for none). */
  setViewing(conversationId: string | null): void {
    this.#viewing = conversationId;
    this.#sendViewing();
  }

  #connect() {
    if (this.#stopped) return;
    this.#handlers.onStatus("connecting");
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/api/ws`);
    this.#socket = socket;

    socket.onmessage = (message) => {
      let parsed: ReturnType<typeof RealtimeEvent.safeParse>;
      try {
        parsed = RealtimeEvent.safeParse(JSON.parse(String(message.data)));
      } catch {
        return;
      }
      if (!parsed.success) return;
      if (parsed.data.type === "hello") {
        this.#retryMs = FIRST_RETRY_MS;
        this.#handlers.onStatus("open");
        this.#sendViewing();
      }
      this.#handlers.onEvent(parsed.data);
    };

    socket.onclose = (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#handlers.onStatus("closed");
      if (event.code === CLOSE_UNAUTHORIZED) {
        this.#handlers.onUnauthorized();
        return;
      }
      this.#scheduleReconnect();
    };
  }

  #scheduleReconnect() {
    if (this.#stopped || this.#retryTimer) return;
    // Jitter spreads reconnects out if the server restarts with everyone online.
    const delay = this.#retryMs * (0.75 + Math.random() * 0.5);
    this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#connect();
    }, delay);
  }

  /** Reconnects immediately if not connected (app foregrounded, network back). */
  #reconnectNow = () => {
    if (this.#stopped) return;
    const state = this.#socket?.readyState;
    if (state === WebSocket.OPEN || state === WebSocket.CONNECTING) return;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#retryMs = FIRST_RETRY_MS;
    this.#connect();
  };

  #onVisibility = () => {
    if (document.visibilityState === "visible") this.#reconnectNow();
    this.#sendViewing();
  };

  #sendViewing() {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    // A backgrounded app is not "viewing" anything: let pushes through.
    const conversationId = document.visibilityState === "visible" ? this.#viewing : null;
    this.#socket.send(JSON.stringify({ type: "viewing", conversationId }));
  }
}
