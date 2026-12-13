/**
 * Server entry point: load config, migrate the database, start listening
 * (HTTP plus the `/api/ws` WebSocket), and shut down cleanly on SIGTERM
 * (Docker stop) or SIGINT (Ctrl-C).
 */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { createChatServices } from "./chat/services.ts";
import { loadConfig } from "./config.ts";
import { createDatabase } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { createMailer } from "./mail/mailer.ts";
import { assignMissingPolicies } from "./policy/service.ts";
import { createHeaderAuthenticator } from "./realtime/authenticate.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { attachWebSocketServer } from "./realtime/ws-server.ts";

const config = loadConfig();
const { db, pool } = createDatabase(config.DATABASE_URL);

// Never serve requests against an out-of-date schema.
await runMigrations(db);

// Give every member without a policy their role default (PLAN.md §6.5), e.g.
// members created before the policy engine existed.
const backfilled = await assignMissingPolicies(db);
if (backfilled > 0) console.info(`Assigned default policies to ${backfilled} member(s).`);

const auth = createAuth(db, config, createMailer(config));

// One socket registry shared by the chat services (which publish to it) and
// the WebSocket server (which registers sockets in it). Push uses the real
// web-push sender when VAPID keys are configured, and is off otherwise.
const hub = new RealtimeHub();
const chat = createChatServices({ db, config, hub });
if (!chat.notifier.enabled) console.info("Web push is disabled (no VAPID keys configured).");
const app = createApp({ db, auth, config, chat });

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.info(`Server listening on port ${info.port} (public URL ${config.PUBLIC_URL})`);
});

// `serve` creates a plain HTTP/1.1 server here (no TLS: Caddy terminates it).
const websockets = attachWebSocketServer({
  server: server as Server,
  hub,
  authenticate: createHeaderAuthenticator(auth, db),
  publicUrl: config.PUBLIC_URL,
});

/** Stops accepting connections, then closes the database pool. */
function shutdown(signal: string) {
  console.info(`${signal} received, shutting down.`);
  // Open WebSockets would keep `server.close()` waiting forever.
  websockets.close();
  server.close(() => {
    void pool.end().then(() => process.exit(0));
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
