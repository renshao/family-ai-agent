/**
 * `pnpm db:migrate`: applies migrations without starting the server.
 */
import { loadConfig } from "../config.ts";
import { createDatabase } from "./client.ts";
import { runMigrations } from "./migrate.ts";

const config = loadConfig();
const { db, pool } = createDatabase(config.DATABASE_URL);
try {
  await runMigrations(db);
  console.log("Migrations applied.");
} finally {
  await pool.end();
}
