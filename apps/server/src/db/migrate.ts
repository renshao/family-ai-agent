/**
 * Applies pending SQL migrations from `apps/server/drizzle/`. Runs at server
 * startup so a deployment never serves requests against an outdated schema.
 */
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Database } from "./client.ts";

/** Absolute path of the generated migrations folder. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * Brings the database schema up to date. Safe to run repeatedly: applied
 * migrations are recorded and skipped.
 */
export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
