/**
 * Tables owned by better-auth: sessions, linked accounts, one-time
 * verification tokens (magic links) and passkeys.
 *
 * Column sets follow better-auth 1.7's core schema and passkey plugin; the
 * model-to-table mapping lives in `src/auth/auth.ts`. better-auth validates
 * this schema at startup, so a mismatch fails loudly instead of at sign-in.
 *
 * These tables have no `family_id`: they belong to a user (who has one) or,
 * for verifications, to nobody yet.
 */
import { sql } from "drizzle-orm";
import { boolean, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, primaryId, timestamptz, updatedAt } from "./columns.ts";
import { users } from "./family.ts";

/** A signed-in browser session. The cookie holds `token`; deleting the row signs the device out. */
export const authSessions = pgTable(
  "auth_sessions",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Member this session belongs to. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** Opaque session token sent in the session cookie. */
    token: text("token").notNull().unique(),

    /** When the session stops being valid. better-auth extends it on use. */
    expiresAt: timestamptz("expires_at").notNull(),

    /** IP address that created the session, for the parent's device list. */
    ipAddress: text("ip_address"),

    /** Browser user agent that created the session, for the parent's device list. */
    userAgent: text("user_agent"),

    /** When the session was created. */
    createdAt: createdAt(),

    /** When better-auth last refreshed the session. */
    updatedAt: updatedAt(),
  },
  (t) => [index("auth_sessions_user_idx").on(t.userId)],
);

/**
 * A credential provider linked to a user. Unused by passkeys and magic links
 * today, but part of better-auth's core schema, so it must exist.
 */
export const authAccounts = pgTable(
  "auth_accounts",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Member this account belongs to. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** The user's id at the provider. */
    accountId: text("account_id").notNull(),

    /** Provider name, e.g. "credential" or an OAuth provider id. */
    providerId: text("provider_id").notNull(),

    /** OAuth access token, if the provider issued one. */
    accessToken: text("access_token"),

    /** OAuth refresh token, if the provider issued one. */
    refreshToken: text("refresh_token"),

    /** OpenID Connect id token, if the provider issued one. */
    idToken: text("id_token"),

    /** When `access_token` expires. */
    accessTokenExpiresAt: timestamptz("access_token_expires_at"),

    /** When `refresh_token` expires. */
    refreshTokenExpiresAt: timestamptz("refresh_token_expires_at"),

    /** OAuth scopes granted, as the provider returned them. */
    scope: text("scope"),

    /** Password hash for email/password accounts. Never set: password sign-in is disabled. */
    password: text("password"),

    /** When the account was linked. */
    createdAt: createdAt(),

    /** When better-auth last updated the account. */
    updatedAt: updatedAt(),
  },
  (t) => [index("auth_accounts_user_idx").on(t.userId)],
);

/** A short-lived one-time value, such as a magic-link token. */
export const authVerifications = pgTable(
  "auth_verifications",
  {
    /**
     * Primary key. The one exception to UUID keys: better-auth derives this id
     * from the token (a hash, not UUID-shaped) so each token maps to exactly one
     * row. Rows it creates without an id still get a UUIDv7, as text.
     */
    id: text("id").primaryKey().default(sql`uuidv7()::text`),

    /** What the value verifies, e.g. the magic-link token (stored hashed). */
    identifier: text("identifier").notNull(),

    /** Payload checked on redemption, e.g. the email address a magic link signs in. */
    value: text("value").notNull(),

    /** After this time the value is rejected. */
    expiresAt: timestamptz("expires_at").notNull(),

    /** When the value was issued. */
    createdAt: createdAt(),

    /** When better-auth last updated the value. */
    updatedAt: updatedAt(),
  },
  (t) => [index("auth_verifications_identifier_idx").on(t.identifier)],
);

/** A WebAuthn passkey registered by a member's device. The main way everyone signs in. */
export const authPasskeys = pgTable(
  "auth_passkeys",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Member who owns the passkey. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** Optional label, e.g. "Mia's iPhone". */
    name: text("name"),

    /** The credential's public key (base64url COSE key). Verifies sign-in signatures. */
    publicKey: text("public_key").notNull(),

    /** WebAuthn credential id (base64url), sent by the device at sign-in. */
    credentialId: text("credential_id").notNull(),

    /** Signature counter from the authenticator; helps detect cloned keys. */
    counter: integer("counter").notNull(),

    /** "singleDevice" or "multiDevice" (synced, e.g. via iCloud Keychain). */
    deviceType: text("device_type").notNull(),

    /** Whether the passkey is backed up to the platform's cloud. */
    backedUp: boolean("backed_up").notNull(),

    /** Comma-separated transports the authenticator supports (e.g. "internal,hybrid"). */
    transports: text("transports"),

    /** Authenticator model id (AAGUID); all zeros on Apple devices. */
    aaguid: text("aaguid"),

    /** When the passkey was registered. */
    createdAt: createdAt(),
  },
  (t) => [
    index("auth_passkeys_user_idx").on(t.userId),
    index("auth_passkeys_credential_idx").on(t.credentialId),
  ],
);
