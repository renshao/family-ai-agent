/**
 * Invite tokens: the secret in an invite link.
 *
 * Only a SHA-256 hash is stored, so someone who reads the database cannot
 * rebuild a working link. Tokens carry 256 bits of randomness, so a plain
 * (unsalted) hash is safe and lets us look tokens up by hash directly.
 */
import { createHash, randomBytes } from "node:crypto";

/** Number of random bytes in a token (256 bits). */
const TOKEN_BYTES = 32;

/** Creates a new random token, URL-safe (base64url, 43 characters). */
export function generateInviteToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Hashes a token for storage and lookup (hex-encoded SHA-256). */
export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
