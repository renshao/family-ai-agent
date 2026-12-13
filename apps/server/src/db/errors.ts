/**
 * Helpers for recognizing Postgres errors, which Drizzle may wrap in its own
 * error type (the original is then in `cause`).
 */

/** Postgres SQLSTATE for a unique constraint violation. */
const UNIQUE_VIOLATION = "23505";

/** Shape of the fields we read from a `pg` driver error. */
type PgErrorFields = { code?: unknown; constraint?: unknown };

/** Finds the underlying `pg` error, whether thrown directly or wrapped by Drizzle. */
function pgErrorOf(error: unknown): PgErrorFields | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error) return error as PgErrorFields;
  if ("cause" in error) return pgErrorOf((error as { cause: unknown }).cause);
  return undefined;
}

/**
 * Returns the constraint name if `error` is a unique violation, otherwise
 * undefined. Lets callers turn races (two people claiming one handle) into
 * friendly errors.
 */
export function uniqueViolationConstraint(error: unknown): string | undefined {
  const pgError = pgErrorOf(error);
  if (pgError?.code !== UNIQUE_VIOLATION) return undefined;
  return typeof pgError.constraint === "string" ? pgError.constraint : "unknown";
}
