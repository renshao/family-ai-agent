/**
 * In-memory registry of open WebSocket connections, keyed by member.
 *
 * The hub only routes already-authorized events to sockets: it never decides
 * who may see what. Callers (see `realtime.ts`) choose the recipients, e.g.
 * the current members of a conversation. It has no network or database code,
 * so it can be unit tested with fake sockets.
 *
 * A single process holds every connection (one server per family install,
 * PLAN.md §3), so no cross-process fan-out is needed.
 */
import type { RealtimeEvent } from "@family-ai/shared";

/** `WebSocket.OPEN` from the `ws` package; repeated so the hub does not depend on it. */
const SOCKET_OPEN = 1;

/** The parts of a `ws` WebSocket the hub uses. Fake sockets in tests implement just this. */
export interface RealtimeSocket {
  /** Connection state; the hub only sends when it is `1` (open). */
  readonly readyState: number;
  /** Sends one text frame. */
  send(data: string): void;
  /** Sends a protocol-level ping; a live client answers with a pong. */
  ping(): void;
  /** Closes the connection gracefully with a code and reason. */
  close(code?: number, reason?: string): void;
  /** Destroys the connection immediately, without a closing handshake. */
  terminate(): void;
}

/** State the hub keeps for one open socket. */
type Connection = {
  /** Member the socket was authenticated as. */
  userId: string;
  /** The socket. */
  socket: RealtimeSocket;
  /** Whether a pong arrived since the last heartbeat sweep. */
  alive: boolean;
  /**
   * Conversation this device has open in the foreground, as reported by the
   * client, or null. Only used to skip push notifications for it.
   */
  viewing: string | null;
};

/** Routes realtime events to the open sockets of specific members. */
export class RealtimeHub {
  /** Open connections per member id (a member may have several devices). */
  readonly #byUser = new Map<string, Set<Connection>>();

  /** Reverse lookup from socket to its connection state. */
  readonly #bySocket = new Map<RealtimeSocket, Connection>();

  /**
   * Registers an authenticated socket for `userId`.
   *
   * @param userId The member the socket was authenticated as (never client-supplied).
   * @param socket The open socket.
   */
  add(userId: string, socket: RealtimeSocket): void {
    const connection: Connection = { userId, socket, alive: true, viewing: null };
    this.#bySocket.set(socket, connection);
    let set = this.#byUser.get(userId);
    if (!set) {
      set = new Set();
      this.#byUser.set(userId, set);
    }
    set.add(connection);
  }

  /** Forgets a socket (call when it closes). Unknown sockets are ignored. */
  remove(socket: RealtimeSocket): void {
    const connection = this.#bySocket.get(socket);
    if (!connection) return;
    this.#bySocket.delete(socket);
    const set = this.#byUser.get(connection.userId);
    set?.delete(connection);
    if (set?.size === 0) this.#byUser.delete(connection.userId);
  }

  /** Sends `event` to every open socket of one member. */
  publishToUser(userId: string, event: RealtimeEvent): void {
    this.publishToUsers([userId], event);
  }

  /**
   * Sends `event` to every open socket of each listed member. The event is
   * serialized once. A failing socket is dropped without affecting the others.
   */
  publishToUsers(userIds: Iterable<string>, event: RealtimeEvent): void {
    const data = JSON.stringify(event);
    for (const userId of new Set(userIds)) {
      for (const connection of this.#byUser.get(userId) ?? []) {
        if (connection.socket.readyState !== SOCKET_OPEN) continue;
        try {
          connection.socket.send(data);
        } catch (error) {
          console.warn("Realtime send failed; dropping socket.", error);
          this.remove(connection.socket);
          connection.socket.terminate();
        }
      }
    }
  }

  /** Records which conversation a socket's device has open in the foreground (null for none). */
  setViewing(socket: RealtimeSocket, conversationId: string | null): void {
    const connection = this.#bySocket.get(socket);
    if (connection) connection.viewing = conversationId;
  }

  /** Whether any of the member's devices has this conversation open in the foreground right now. */
  isViewing(userId: string, conversationId: string): boolean {
    for (const connection of this.#byUser.get(userId) ?? []) {
      if (connection.viewing === conversationId && connection.socket.readyState === SOCKET_OPEN) return true;
    }
    return false;
  }

  /** Marks a socket as alive; call when it answers a ping with a pong. */
  markAlive(socket: RealtimeSocket): void {
    const connection = this.#bySocket.get(socket);
    if (connection) connection.alive = true;
  }

  /**
   * One heartbeat round. Sockets that did not answer the previous ping are
   * terminated (dead phones, dropped Wi-Fi); the rest are pinged again and
   * must answer before the next sweep.
   */
  sweep(): void {
    for (const connection of [...this.#bySocket.values()]) {
      if (!connection.alive) {
        this.remove(connection.socket);
        connection.socket.terminate();
        continue;
      }
      connection.alive = false;
      try {
        connection.socket.ping();
      } catch {
        this.remove(connection.socket);
        connection.socket.terminate();
      }
    }
  }

  /** Every registered socket with the member it belongs to (for session re-checks). */
  connections(): Array<{ userId: string; socket: RealtimeSocket }> {
    return [...this.#bySocket.values()].map(({ userId, socket }) => ({ userId, socket }));
  }

  /** Number of open sockets for one member, or in total when `userId` is omitted. */
  connectionCount(userId?: string): number {
    if (userId === undefined) return this.#bySocket.size;
    return this.#byUser.get(userId)?.size ?? 0;
  }
}
