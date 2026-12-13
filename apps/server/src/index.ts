/**
 * Server entry point: load config, migrate the database, start listening,
 * and shut down cleanly on SIGTERM (Docker stop) or SIGINT (Ctrl-C).
 */
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { loadConfig } from "./config.ts";
import { createDatabase } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { createMailer } from "./mail/mailer.ts";
import { assignMissingPolicies } from "./policy/service.ts";

const config = loadConfig();
const { db, pool } = createDatabase(config.DATABASE_URL);

// Never serve requests against an out-of-date schema.
await runMigrations(db);

// Give every member without a policy their role default (PLAN.md §6.5), e.g.
// members created before the policy engine existed.
const backfilled = await assignMissingPolicies(db);
if (backfilled > 0) console.info(`Assigned default policies to ${backfilled} member(s).`);

const auth = createAuth(db, config, createMailer(config));
const app = createApp({ db, auth, config });

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.info(`Server listening on port ${info.port} (public URL ${config.PUBLIC_URL})`);
});

/** Stops accepting connections, then closes the database pool. */
function shutdown(signal: string) {
  console.info(`${signal} received, shutting down.`);
  server.close(() => {
    void pool.end().then(() => process.exit(0));
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
