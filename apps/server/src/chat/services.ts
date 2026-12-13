/**
 * The chat service bundle: everything chat code needs besides the request,
 * built once at startup and shared by the HTTP routes and (from build step 2)
 * the agent loop.
 *
 * Seams for the agent loop:
 * - `onUserMessage`: called after every member message is committed.
 * - `realtime`: publish `message.delta` / `agent.typing` etc. to a room.
 * - `postMessage()` / `updateMessage()` in `./messages.ts`: insert agent or
 *   system messages and change their status, with the right events and pushes.
 */
import type { Config } from "../config.ts";
import type { Database } from "../db/client.ts";
import { createPushNotifier, type MessageNotifier, type ShouldNotify } from "../push/notifier.ts";
import { createWebPushSend, type PushSend } from "../push/web-push.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createRealtime, type Realtime } from "../realtime/realtime.ts";
import type { ConversationRow, StoredMessage } from "./types.ts";

/**
 * Hook called after a member's message is committed and announced.
 *
 * Fire-and-forget: it runs after the HTTP response is decided, its promise
 * is not awaited by the request, and anything it throws (or rejects with) is
 * logged and swallowed. It can never fail or slow down the member's POST.
 * The agent loop uses it to decide whether to take a turn (agent @mentioned
 * in a group, `agentMode = always`, or any message in an agent DM).
 *
 * @param message The stored message (status `visible`), body with `<@uuid>`
 *   tokens and resolved `mentions` (check for `{ kind: "agent" }`).
 * @param conversation The conversation row it was posted in.
 * @param chat The chat services, for posting the reply.
 */
export type OnUserMessage = (
  message: StoredMessage,
  conversation: ConversationRow,
  chat: ChatServices,
) => void | Promise<void>;

/** Shared dependencies of all chat operations. */
export type ChatServices = {
  /** Database handle. */
  db: Database;
  /** Realtime publishing (WebSocket fan-out). */
  realtime: Realtime;
  /** Connection registry behind `realtime`; the WebSocket server registers sockets here. */
  hub: RealtimeHub;
  /** Push notifications for newly visible messages. */
  notifier: MessageNotifier;
  /** VAPID public key for clients, or null when push is disabled. */
  vapidPublicKey: string | null;
  /** Agent-loop seam; see {@link OnUserMessage}. Undefined until step 2 plugs in. */
  onUserMessage: OnUserMessage | undefined;
};

/** Options for {@link createChatServices}. Everything but `db` and `config` is optional. */
export type ChatServicesOptions = {
  /** Database handle. */
  db: Database;
  /** Server configuration (VAPID keys). */
  config: Config;
  /** Socket registry; a fresh, empty one by default (tests need no WebSocket server). */
  hub?: RealtimeHub;
  /**
   * Push transport. Default: the real `web-push` sender when VAPID keys are
   * configured, otherwise disabled. Tests pass a fake; pass null to disable.
   */
  pushSend?: PushSend | null;
  /** Per-recipient push veto (quiet hours). Default: always notify. */
  shouldNotify?: ShouldNotify;
  /** Agent-loop hook. */
  onUserMessage?: OnUserMessage;
};

/**
 * Builds the chat services.
 *
 * Usage in step 2 (the hook can refer to the bundle it receives):
 * ```ts
 * const chat = createChatServices({ db, config, hub, onUserMessage: (m, c, chat) => agent.onMessage(m, c, chat) });
 * const app = createApp({ db, auth, config, chat });
 * ```
 */
export function createChatServices(options: ChatServicesOptions): ChatServices {
  const hub = options.hub ?? new RealtimeHub();
  const realtime = createRealtime(options.db, hub);
  const send = options.pushSend === undefined ? createWebPushSend(options.config) : options.pushSend;
  const notifier = createPushNotifier({
    db: options.db,
    send,
    realtime,
    shouldNotify: options.shouldNotify,
  });
  return {
    db: options.db,
    realtime,
    hub,
    notifier,
    vapidPublicKey: send ? (options.config.VAPID_PUBLIC_KEY ?? null) : null,
    onUserMessage: options.onUserMessage,
  };
}
