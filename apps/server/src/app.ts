/**
 * The HTTP application: wires better-auth and the API routes into one Hono app.
 * Kept separate from `index.ts` (which listens on a port) so tests can call
 * `app.request()` directly.
 */
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "./auth/auth.ts";
import type { Config } from "./config.ts";
import type { Database } from "./db/client.ts";
import type { AppEnv } from "./routes/context.ts";
import { factRoutes } from "./routes/facts.ts";
import { inviteRoutes } from "./routes/invites.ts";
import { meRoutes } from "./routes/me.ts";
import { policyRoutes } from "./routes/policies.ts";

/** Builds the Hono app with every route mounted under `/api`. */
export function createApp(deps: { db: Database; auth: Auth; config: Config }) {
  const app = new Hono<AppEnv>();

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
  app.route("/api/facts", factRoutes(deps));
  app.route("/api/policies", policyRoutes(deps));

  // Unknown API paths get JSON, not the web app's HTML.
  app.notFound((c) => c.json({ error: "not_found" }, 404));

  // Log unexpected errors server-side; never leak details to the client.
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
