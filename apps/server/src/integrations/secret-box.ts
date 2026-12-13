/**
 * Encryption of integration secrets at rest (`integrations.config_encrypted`),
 * with AES-256-GCM keyed by `INTEGRATIONS_ENCRYPTION_KEY`.
 *
 * Format of a sealed value: `v1.<iv>.<tag>.<ciphertext>`, each part base64url.
 * - A fresh random 96-bit IV per value (GCM's recommended size; never reused).
 * - The GCM tag authenticates the ciphertext: a tampered or truncated value
 *   fails to open instead of decrypting to garbage.
 * - Additional authenticated data binds each value to its family and kind
 *   (e.g. `caldav:<familyId>`), so a ciphertext copied into another family's
 *   row, or into another kind of integration, does not open.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Version prefix of the sealed format, so the format can change later without guessing. */
const FORMAT_VERSION = "v1";

/** Bytes in an AES-256 key. */
const KEY_BYTES = 32;

/** Bytes in a GCM IV (96 bits, the size GCM is designed for). */
const IV_BYTES = 12;

/** Thrown when a sealed value can't be opened (wrong key, wrong family or kind, tampered, or malformed). */
export class SecretBoxError extends Error {
  override name = "SecretBoxError";
}

/** Seals and opens secrets with one key. */
export type SecretBox = {
  /**
   * Encrypts `plaintext`, bound to `context`.
   *
   * @param plaintext The secret (e.g. JSON settings with a password).
   * @param context Binding such as `caldav:<familyId>`; the same value is needed to open it.
   * @returns The sealed string to store.
   */
  seal(plaintext: string, context: string): string;
  /**
   * Decrypts a value sealed with {@link SecretBox.seal}.
   *
   * @throws SecretBoxError when the value doesn't open with this key and context.
   */
  open(sealed: string, context: string): string;
};

/**
 * Creates a secret box from the base64 key in the config.
 *
 * @param base64Key 32 bytes, base64-encoded (`openssl rand -base64 32`).
 * @throws Error if the key is not 32 bytes.
 */
export function createSecretBox(base64Key: string): SecretBox {
  const key = Buffer.from(base64Key, "base64");
  if (key.length !== KEY_BYTES) throw new Error("INTEGRATIONS_ENCRYPTION_KEY must be 32 bytes, base64-encoded.");

  return {
    seal(plaintext, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(context, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [FORMAT_VERSION, iv, tag, ciphertext].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(".");
    },
    open(sealed, context) {
      const parts = sealed.split(".");
      if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) throw new SecretBoxError("Unrecognized sealed value.");
      const [, iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv!);
        decipher.setAAD(Buffer.from(context, "utf8"));
        decipher.setAuthTag(tag!);
        return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString("utf8");
      } catch {
        // Never include the cause: it says nothing useful and must not leak key material.
        throw new SecretBoxError("The sealed value could not be opened (wrong key, or tampered).");
      }
    },
  };
}
