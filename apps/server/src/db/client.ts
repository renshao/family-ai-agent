/**
 * Database connection: one `pg` connection pool wrapped by Drizzle with the
 * full schema, so relational queries and typed results are available everywhere.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.ts";

/** Typed Drizzle database handle used throughout the server. */
export type Database = ReturnType<typeof createDatabase>["db"];

/** A database handle or an open transaction; functions taking this work in either. */
export type DbOrTx = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Opens a connection pool to Postgres.
 *
 * @param databaseUrl Postgres connection string.
 * @returns The Drizzle handle and the underlying pool (close it on shutdown).
 */
export function createDatabase(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const db = drizzle({ client: pool, schema });
  return { db, pool };
}
