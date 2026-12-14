/**
 * Server entry point: load config, migrate the database, start listening
 * (HTTP plus the `/api/ws` WebSocket), and shut down cleanly on SIGTERM
 * (Docker stop) or SIGINT (Ctrl-C).
 */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createPushParentNotifier } from "./agent/parent-alerts.ts";
import { summarizeConversation } from "./agent/summarize.ts";
import { createAgentRunner } from "./agent/turn.ts";
import { createApp } from "./app.ts";
import { createCalendarApprovalHandler } from "./integrations/caldav/approval-handler.ts";
import { createAuth } from "./auth/auth.ts";
import { createChatServices } from "./chat/services.ts";
import { loadConfig } from "./config.ts";
import { createDatabase } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { runWeeklyDigests } from "./digests/weekly.ts";
import { startJobs, type RunningJobs } from "./jobs/queue.ts";
import { createDeviceAddedNotifier } from "./devices/notify.ts";
import { createLlmProvider } from "./llm/provider.ts";
import { createMailer } from "./mail/mailer.ts";
import { assignMissingPolicies } from "./policy/service.ts";
import { createShouldNotify } from "./policy/time-gate.ts";
import { createWebPushSend } from "./push/web-push.ts";
import { createHeaderAuthenticator } from "./realtime/authenticate.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { attachWebSocketServer } from "./realtime/ws-server.ts";
import { createToolServices } from "./tools/services.ts";

const config = loadConfig();
const { db, pool } = createDatabase(config.DATABASE_URL);

// Never serve requests against an out-of-date schema.
await runMigrations(db);

// Give every member without a policy their role default (PLAN.md §6.5), e.g.
// members created before the policy engine existed.
const backfilled = await assignMissingPolicies(db);
if (backfilled > 0) console.info(`Assigned default policies to ${backfilled} member(s).`);

// One socket registry shared by the chat services (which publish to it) and
// the WebSocket server (which registers sockets in it). Push uses the real
// web-push sender when VAPID keys are configured, and is off otherwise.
const hub = new RealtimeHub();

// The agent loop (PLAN.md §7). Without an OpenRouter key the agent answers
// with a "not set up yet" notice, and moderation would fail closed anyway.
const llm = createLlmProvider(config);
if (!llm) console.info("The agent is off (no OPENROUTER_API_KEY configured).");

// Background jobs. They always run: weekly digests need no model. Summaries
// do, but without a model the agent never runs, so none are requested.
const jobs: RunningJobs = await startJobs(config.DATABASE_URL, {
  summarize: async (job) => {
    if (llm) await summarizeConversation(db, llm, job);
  },
  // Weekly parent digests (counts only), pushed to parents Monday morning local time.
  weeklyDigest: () => runWeeklyDigests(db, createWebPushSend(config)),
});

// Services behind the agent's tools (web search, calendar, ...), shared with
// the routes that manage them. Each tool is only offered when the merged
// policy permits it and its service is configured.
const toolServices = createToolServices(config);

const agent = createAgentRunner({
  db,
  llm,
  tools: toolServices,
  // Parent alerts (distress, blocks) go out by web push to every parent.
  parentNotifier: createPushParentNotifier(db, createWebPushSend(config)),
  jobs,
});

const chat = createChatServices({
  db,
  config,
  hub,
  // A child's quiet hours also mute their push notifications (PLAN.md §6.2).
  shouldNotify: createShouldNotify(db),
  // Every committed member message goes to the agent loop, which decides
  // whether it is a trigger (DM, @mention, or a group set to "always").
  onUserMessage: (message, conversation, services) => agent.onUserMessage(message, conversation, services),
});
if (!chat.notifier.enabled) console.info("Web push is disabled (no VAPID keys configured).");

// Auth comes after chat: a device signed in with a device link is announced
// in the member's agent chat, and for teens and kids pushed to the parents.
const auth = createAuth(db, config, createMailer(config), {
  onDeviceLinkRedeemed: createDeviceAddedNotifier(chat, createWebPushSend(config)),
});
const app = createApp({
  db,
  auth,
  config,
  chat,
  tools: toolServices,
  // What approving each kind of request does, beyond the built-in extra-time
  // and handle-change handlers: an approved calendar proposal is written to
  // the family calendar.
  approvalHandlers: { calendar_event: createCalendarApprovalHandler(toolServices) },
});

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
    // Let running agent turns finish (they write their audit rows), then
    // stop the job workers and close the pool.
    void agent
      .idle()
      .then(() => jobs.stop())
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
