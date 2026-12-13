/**
 * Test helpers: a throwaway Postgres database per test file, migrated from
 * scratch, plus factories for the rows most tests need.
 *
 * Requires Postgres 18 (`docker compose -f compose.dev.yaml up -d`). Set
 * TEST_DATABASE_URL to use a server other than the dev default.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import type { Config } from "../src/config.ts";
import { createDatabase, type Database } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { agents, families, familyHandles } from "../src/db/schema/index.ts";
import type { Email, Mailer } from "../src/mail/mailer.ts";

/** Server used to create test databases. */
const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://family_ai:family_ai@localhost:5432/family_ai";

/** A migrated, empty database that is dropped by `drop()`. */
export type TestDatabase = { db: Database; url: string; drop: () => Promise<void> };

/** Creates a uniquely named database, applies all migrations, and returns a handle to it. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `family_ai_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  await runMigrations(db);

  return {
    db,
    url: url.toString(),
    drop: async () => {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: ADMIN_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}

/** Inserts a family with an agent whose handle is `sage`. */
export async function createFamily(db: Database, name = "Test Family") {
  const [family] = await db
    .insert(families)
    .values({ name, timezone: "America/Los_Angeles" })
    .returning();
  if (!family) throw new Error("no family");
  const [agent] = await db
    .insert(agents)
    .values({ familyId: family.id, handle: "sage", name: "Sage" })
    .returning();
  if (!agent) throw new Error("no agent");
  await db
    .insert(familyHandles)
    .values({ familyId: family.id, handle: "sage", ownerKind: "agent", ownerId: agent.id });
  return family;
}

/** Configuration for building the app in tests. */
export function testConfig(databaseUrl: string): Config {
  return {
    NODE_ENV: "test",
    PORT: 0,
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: "http://localhost:5173",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123",
    APP_NAME: "Family AI",
    SMTP_URL: undefined,
    MAIL_FROM: undefined,
    // Tests never call real models; they inject a fake LLM provider instead.
    OPENROUTER_API_KEY: undefined,
    VAPID_PUBLIC_KEY: undefined,
    VAPID_PRIVATE_KEY: undefined,
    VAPID_SUBJECT: undefined,
    // Integrations (the calendar) are off unless a test sets a key.
    INTEGRATIONS_ENCRYPTION_KEY: undefined,
    // Files go to a scratch directory, never into the repository.
    DATA_DIR: join(tmpdir(), "family-ai-test-data"),
  };
}

/** A mailer that records emails instead of sending them. */
export function recordingMailer(): Mailer & { sent: Email[] } {
  const sent: Email[] = [];
  return {
    sent,
    async send(email) {
      sent.push(email);
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers (chat tests): requests as a browser on the app's origin, and
// joining a family through a real invite to get a session cookie.
// ---------------------------------------------------------------------------

/** Origin of the web app in tests (matches `testConfig().PUBLIC_URL`). */
export const TEST_ORIGIN = "http://localhost:5173";

/** Anything with Hono's `app.request()`. */
export type RequestableApp = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

/** Sends a request as a browser on our origin would, optionally with a session cookie and JSON body. */
export async function sendRequest(
  app: RequestableApp,
  path: string,
  init: { method?: string; json?: unknown; cookie?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { Origin: TEST_ORIGIN };
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  if (init.cookie) headers.Cookie = init.cookie;
  return app.request(`${TEST_ORIGIN}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
}

/** Turns a response's Set-Cookie headers into a Cookie request header. */
export function cookieFromResponse(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/**
 * Creates an invite in `familyId` and accepts it over HTTP, like a new member would.
 *
 * @returns The new member's session cookie and user id.
 */
export async function joinFamily(
  app: RequestableApp,
  db: Database,
  familyId: string,
  opts: { role: "parent" | "teen" | "kid"; handle: string; displayName?: string; email?: string; admin?: boolean },
): Promise<{ cookie: string; userId: string }> {
  const { createInvite } = await import("../src/invites/service.ts");
  const { token } = await createInvite(db, {
    familyId,
    createdBy: null,
    role: opts.role,
    handle: opts.handle,
    displayName: opts.displayName ?? opts.handle,
    ttlHours: 1,
    grantsAdmin: opts.admin ?? false,
  });
  const email = opts.email ?? (opts.role === "parent" ? `${opts.handle}@example.com` : undefined);
  const response = await sendRequest(app, "/api/auth/invite/accept", {
    json: { token, ...(email ? { email } : {}) },
  });
  if (response.status !== 200) throw new Error(`Joining failed: ${response.status} ${await response.text()}`);
  const cookie = cookieFromResponse(response);
  const me = (await (await sendRequest(app, "/api/me", { cookie })).json()) as { id: string };
  return { cookie, userId: me.id };
}
