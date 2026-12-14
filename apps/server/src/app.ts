/**
 * The HTTP application: wires better-auth and the API routes into one Hono app.
 * Kept separate from `index.ts` (which listens on a port) so tests can call
 * `app.request()` directly.
 */
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { builtinApprovalHandlers } from "./approvals/builtin-handlers.ts";
import type { ApprovalHandlers } from "./approvals/handlers.ts";
import type { Auth } from "./auth/auth.ts";
import { createChatServices, type ChatServices } from "./chat/services.ts";
import type { Config } from "./config.ts";
import type { Database } from "./db/client.ts";
import { createWebPushSend, type PushSend } from "./push/web-push.ts";
import { accessRoutes } from "./routes/access.ts";
import { agentRoutes } from "./routes/agent.ts";
import { attachmentRoutes } from "./routes/attachments.ts";
import { approvalRoutes } from "./routes/approvals.ts";
import type { AppEnv } from "./routes/context.ts";
import { dashboardRoutes } from "./routes/dashboard.ts";
import { chatRoutes } from "./routes/conversations.ts";
import { factRoutes } from "./routes/facts.ts";
import { integrationRoutes } from "./routes/integrations.ts";
import { deviceLinkRoutes } from "./routes/device-links.ts";
import { inviteRoutes } from "./routes/invites.ts";
import { meRoutes } from "./routes/me.ts";
import { policyRoutes } from "./routes/policies.ts";
import { pushRoutes } from "./routes/push.ts";
import { createToolServices, type ToolServices } from "./tools/services.ts";

/**
 * Builds the Hono app with every route mounted under `/api`.
 *
 * @param deps.chat Chat services (realtime hub, push, agent-loop hook). Built
 *   from `db` and `config` when omitted, which is what most tests want: no
 *   WebSocket server, push disabled unless VAPID keys are configured.
 * @param deps.approvalHandlers Extra approval handlers (e.g. `calendar_event`
 *   from the calendar tool), merged over the built-in `extra_time` and
 *   `handle_change` handlers.
 * @param deps.pushSend Web-push transport for parent notifications about
 *   approval requests and weekly digests. Defaults to the real sender when
 *   VAPID keys are configured; tests pass a fake (or null for none).
 * @param deps.tools Services behind the agent's tools (calendar, files,
 *   speech), shared with the agent loop. Built from `config` when omitted.
 */
export function createApp(deps: {
  db: Database;
  auth: Auth;
  config: Config;
  chat?: ChatServices;
  approvalHandlers?: ApprovalHandlers;
  pushSend?: PushSend | null;
  tools?: ToolServices;
}) {
  const app = new Hono<AppEnv>();
  const chat = deps.chat ?? createChatServices({ db: deps.db, config: deps.config });
  const pushSend = deps.pushSend === undefined ? createWebPushSend(deps.config) : deps.pushSend;
  const approvalHandlers: ApprovalHandlers = { ...builtinApprovalHandlers(), ...deps.approvalHandlers };
  const tools = deps.tools ?? createToolServices(deps.config);

  // better-auth handles everything under /api/auth: passkeys, magic links,
  // sessions, sign-out and invite acceptance.
  app.on(["GET", "POST"], "/api/auth/*", (c) => deps.auth.handler(c.req.raw));

  // Liveness and database check for Docker and uptime monitors.
  app.get("/api/health", async (c) => {
    await deps.db.execute(sql`select 1`);
    return c.json({ ok: true });
  });

  app.route("/api/me", meRoutes(deps));
  app.route("/api/invites", inviteRoutes(deps));
  app.route("/api/device-links", deviceLinkRoutes(deps));
  app.route("/api/facts", factRoutes(deps));
  app.route("/api/policies", policyRoutes(deps));
  app.route("/api/approvals", approvalRoutes({ db: deps.db, auth: deps.auth, chat, pushSend, handlers: approvalHandlers }));
  app.route("/api/access", accessRoutes(deps));
  app.route("/api/dashboard", dashboardRoutes(deps));
  app.route("/api/agent", agentRoutes(deps));
  app.route("/api/integrations", integrationRoutes({ db: deps.db, auth: deps.auth, tools }));
  app.route("/api", attachmentRoutes({ db: deps.db, auth: deps.auth, tools }));
  app.route("/api", chatRoutes({ auth: deps.auth, chat }));
  app.route("/api/push", pushRoutes({ auth: deps.auth, chat }));

  // Unknown API paths get JSON, not the web app's HTML.
  app.notFound((c) => c.json({ error: "not_found" }, 404));

  // Log unexpected errors server-side; never leak details to the client.
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
