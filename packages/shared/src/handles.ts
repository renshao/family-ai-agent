/**
 * Handle rules (PLAN.md §5, "Family and people").
 *
 * A handle is the @name used to mention someone. Handles are unique only
 * within a family, never globally, so nobody can look up a child across
 * families. The database enforces uniqueness; this module enforces the format.
 */
import { z } from "zod";

/** Shortest allowed handle, in characters. */
export const HANDLE_MIN_LENGTH = 2;

/** Longest allowed handle, in characters. */
export const HANDLE_MAX_LENGTH = 20;

/** Lowercase letter first, then lowercase letters, digits or underscores. */
export const HANDLE_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Handles nobody may take, because they are mention keywords (`everyone`,
 * `here`, `all`), name a group (`parents`, `admin`) or could impersonate the
 * system or the agent.
 */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "everyone",
  "here",
  "all",
  "admin",
  "parents",
  "system",
  "agent",
  "ai",
]);

/**
 * Validates a handle and normalizes it to lowercase.
 *
 * Input is trimmed and lowercased first, so "@Mia" style typing mistakes are
 * not rejected for case alone; the leading "@" is still rejected.
 */
export const HandleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(HANDLE_MIN_LENGTH, `Handles are at least ${HANDLE_MIN_LENGTH} characters.`)
  .max(HANDLE_MAX_LENGTH, `Handles are at most ${HANDLE_MAX_LENGTH} characters.`)
  .regex(HANDLE_PATTERN, "Use a-z, 0-9 and _, starting with a letter.")
  .refine((handle) => !RESERVED_HANDLES.has(handle), "That handle is reserved.");
