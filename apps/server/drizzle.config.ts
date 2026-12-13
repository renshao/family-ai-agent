/**
 * drizzle-kit configuration: generates SQL migrations from `src/db/schema`
 * into `drizzle/`. Migrations are committed and applied at server startup.
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    // Only needed for introspection commands; `generate` works offline.
    url: process.env.DATABASE_URL ?? "postgres://family_ai:family_ai@localhost:5432/family_ai",
  },
  strict: true,
  verbose: true,
});
