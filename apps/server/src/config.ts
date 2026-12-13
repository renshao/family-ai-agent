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

  /**
   * OpenRouter API key, used for every model call: chat, moderation, image and
   * speech. Optional so the chat itself runs without it; when it is missing the
   * agent refuses to run and moderation fails closed (see `src/llm/provider.ts`).
   */
  OPENROUTER_API_KEY: z.string().min(1).optional(),

  /**
   * VAPID key pair for web push (base64url), generated once per install with
   * `npx web-push generate-vapid-keys`. Without them, push is disabled and
   * the app still works (members just get no notifications).
   */
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),

  /** Private half of the VAPID key pair. Never sent to clients. */
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),

  /**
   * Key that encrypts integration secrets at rest (`integrations.config_encrypted`,
   * e.g. the family's iCloud app-specific password), with AES-256-GCM: 32 random
   * bytes, base64-encoded (generate with `openssl rand -base64 32`). Optional:
   * without it, integrations (the family calendar) can't be set up or used,
   * because secrets are never stored in plain text. Changing it makes stored
   * integrations unreadable; they then have to be set up again.
   */
  INTEGRATIONS_ENCRYPTION_KEY: z
    .string()
    .refine((value) => Buffer.from(value, "base64").length === 32, "Must be 32 bytes, base64-encoded.")
    .optional(),

  /**
   * Directory for files the server stores itself: generated images and
   * cached speech audio (under `attachments/`). Relative paths are resolved
   * against the server's working directory. Mount a volume here in Docker.
   */
  DATA_DIR: z.string().min(1).default("./data"),

  /**
   * Contact for push services, as a `mailto:` or `https:` URL. Push services
   * use it to reach the operator if the install misbehaves.
   */
  VAPID_SUBJECT: z.string().min(1).optional(),
});

/** Validated server configuration. */
export type Config = z.infer<typeof EnvSchema>;

/**
 * Parses and validates configuration from `env`.
 *
 * @throws Error listing every invalid or missing variable.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty variables as unset: `.env.example` and compose.yaml pass
  // optional settings (SMTP_URL, VAPID_*, ...) as "" when they're not configured.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const result = EnvSchema.safeParse(present);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  return result.data;
}
