/**
 * Server configuration, read once from environment variables and validated
 * at startup. A missing or malformed setting stops the server immediately
 * rather than failing later in the middle of a request.
 */
import { z } from "zod";

const EnvSchema = z.object({
  /** `production` enables secure-only behaviour (no magic links in logs, etc.). */
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  /** Port the HTTP server listens on (behind Caddy in production). */
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  /** Postgres 18+ connection string. */
  DATABASE_URL: z.url(),

  /**
   * The origin members open in their browser, e.g. "https://family.example.com"
   * (or "http://localhost:5173" in development). Used for invite links, cookie
   * and CSRF checks, and as the passkey relying party.
   */
  PUBLIC_URL: z.url().transform((url) => url.replace(/\/+$/, "")),

  /** Secret that signs session cookies. At least 32 characters; generate with `openssl rand -base64 32`. */
  BETTER_AUTH_SECRET: z.string().min(32),

  /** Name shown in emails and as the passkey "website" name on the device. */
  APP_NAME: z.string().min(1).default("Family AI"),

  /** SMTP connection URL for magic-link emails, e.g. "smtps://user:pass@smtp.example.com". */
  SMTP_URL: z.url().optional(),

  /** Sender address for emails. Defaults to no-reply@<PUBLIC_URL host>. */
  MAIL_FROM: z.string().optional(),
});

/** Validated server configuration. */
export type Config = z.infer<typeof EnvSchema>;

/**
 * Parses and validates configuration from `env`.
 *
 * @throws Error listing every invalid or missing variable.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return result.data;
}
