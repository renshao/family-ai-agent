/**
 * The WebSocket endpoint at `/api/ws`: authenticates upgrade requests, hands
 * accepted sockets to the {@link RealtimeHub}, and keeps the registry healthy
 * with heartbeats and periodic session re-checks.
 *
 * Clients only receive events here; the one thing they may send is which
 * conversation they are looking at (to skip redundant push notifications).
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { ClientRealtimeMessage, type RealtimeEvent } from "@family-ai/shared";
import { WebSocketServer, type WebSocket } from "ws";
import type { AuthenticateHeaders } from "./authenticate.ts";
import type { RealtimeHub } from "./hub.ts";

/** Path the web app connects to. Caddy and the Vite dev proxy forward it to this server. */
export const WEBSOCKET_PATH = "/api/ws";

/** How often dead sockets are detected: each sweep pings, and a socket missing two pongs in a row is dropped. */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** How often every open socket's session is re-checked, so sign-out and suspension also end realtime access. */
const SESSION_RECHECK_INTERVAL_MS = 5 * 60_000;

/** Largest frame a client may send, in bytes. Client messages are tiny; anything bigger is abuse. */
const MAX_CLIENT_FRAME_BYTES = 4 * 1024;

/** WebSocket close code we use when a socket's session is no longer valid (4000–4999 are app-defined). */
export const CLOSE_UNAUTHORIZED = 4001;

/** Options for {@link attachWebSocketServer}. */
export type WebSocketServerOptions = {
  /** The Node HTTP server to listen for upgrade requests on. */
  server: Pick<Server, "on" | "off">;
  /** Registry that accepted sockets are added to. */
  hub: RealtimeHub;
  /** Resolves the session cookie to an active member, or null. */
  authenticate: AuthenticateHeaders;
  /** The only Origin allowed to connect (the app's PUBLIC_URL). */
  publicUrl: string;
  /** Overrides {@link HEARTBEAT_INTERVAL_MS} (tests). */
  heartbeatMs?: number;
  /** Overrides {@link SESSION_RECHECK_INTERVAL_MS} (tests). */
  sessionRecheckMs?: number;
};

/**
 * Starts accepting WebSocket connections on {@link WEBSOCKET_PATH}.
 *
 * @returns `close()`, which stops the timers and closes every socket (for shutdown).
 */
export function attachWebSocketServer(options: WebSocketServerOptions): { close: () => void } {
  const { hub, authenticate, publicUrl } = options;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_FRAME_BYTES });

  /** Request headers each socket was opened with, kept to re-check its session later. */
  const socketHeaders = new Map<WebSocket, Headers>();

  /** Handles one HTTP upgrade request: path, Origin, then session, then accept. */
  async function onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== WEBSOCKET_PATH) return reject(socket, 404, "Not Found");

    // Step 1: Origin check. Browsers always send Origin on WebSocket upgrades
    // and cookies ride along cross-site, so without this any website a member
    // visits could open a socket as them and read family messages
    // (cross-site WebSocket hijacking).
    if (request.headers.origin !== publicUrl) return reject(socket, 403, "Forbidden");

    // Step 2: session check, same rule as HTTP routes (active member only).
    const headers = toHeaders(request);
    const member = await authenticate(headers);
    if (!member) return reject(socket, 401, "Unauthorized");
    if (socket.destroyed) return;

    // Step 3: accept and register under the authenticated member's id. The
    // id comes from the session, never from anything the client sends.
    wss.handleUpgrade(request, socket, head, (ws) => {
      socketHeaders.set(ws, headers);
      hub.add(member.id, ws);
      ws.on("pong", () => hub.markAlive(ws));
      ws.on("message", (data, isBinary) => onClientMessage(ws, data, isBinary));
      ws.on("close", () => {
        hub.remove(ws);
        socketHeaders.delete(ws);
      });
      ws.on("error", () => ws.terminate());
      send(ws, { type: "hello", userId: member.id });
    });
  }

  /** Applies a client message. Unknown or malformed messages are ignored. */
  function onClientMessage(ws: WebSocket, data: unknown, isBinary: boolean) {
    if (isBinary) return;
    let parsed: ReturnType<typeof ClientRealtimeMessage.safeParse>;
    try {
      parsed = ClientRealtimeMessage.safeParse(JSON.parse(String(data)));
    } catch {
      return;
    }
    if (!parsed.success) return;
    // `viewing` only affects the sender's own push notifications, so it needs
    // no membership check: claiming another conversation only mutes yourself.
    if (parsed.data.type === "viewing") hub.setViewing(ws, parsed.data.conversationId);
  }

  /**
   * Re-checks every open socket's session. Fails closed: if the session ended
   * (sign-out, expiry) or the member was suspended, the socket is closed and
   * the client's reconnect attempt is refused.
   */
  async function recheckSessions() {
    for (const { userId, socket } of hub.connections()) {
      const ws = socket as WebSocket;
      const headers = socketHeaders.get(ws);
      const member = headers ? await authenticate(headers) : null;
      if (member?.id !== userId) {
        hub.remove(ws);
        socketHeaders.delete(ws);
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
      }
    }
  }

  const listener = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    onUpgrade(request, socket, head).catch((error: unknown) => {
      console.error("WebSocket upgrade failed.", error);
      socket.destroy();
    });
  };
  options.server.on("upgrade", listener);

  const heartbeat = setInterval(() => hub.sweep(), options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
  const recheck = setInterval(() => {
    recheckSessions().catch((error: unknown) => console.error("Session re-check failed.", error));
  }, options.sessionRecheckMs ?? SESSION_RECHECK_INTERVAL_MS);
  heartbeat.unref();
  recheck.unref();

  return {
    close() {
      clearInterval(heartbeat);
      clearInterval(recheck);
      options.server.off("upgrade", listener);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

/** Sends one event to one socket. */
function send(ws: WebSocket, event: RealtimeEvent) {
  ws.send(JSON.stringify(event));
}

/** Answers a refused upgrade with a plain HTTP status and closes the TCP socket. */
function reject(socket: Duplex, status: number, text: string) {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }
}

/** Converts Node's incoming headers into a fetch `Headers` object for better-auth. */
function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}
