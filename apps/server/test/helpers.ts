/**
 * Test helpers: a throwaway Postgres database per test file, migrated from
 * scratch, plus factories for the rows most tests need.
 *
 * Requires Postgres 18 (`docker compose -f compose.dev.yaml up -d`). Set
 * TEST_DATABASE_URL to use a server other than the dev default.
 */
import { randomBytes } from "node:crypto";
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
