/**
 * Plumbing (PLAN.md §5): web push subscriptions, parent approvals and
 * per-family integration settings.
 */
import { index, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, primaryId, timestamptz, updatedAt } from "./columns.ts";
import { approvalKindEnum, approvalStatusEnum, integrationKindEnum } from "./enums.ts";
import { families, users } from "./family.ts";

/** A device registered for web push notifications (installed web app, iOS 16.4+). */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family of the member. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Member who receives the notifications. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** Push service URL for this device, issued by the browser. Unique per device. */
    endpoint: text("endpoint").notNull().unique(),

    /** Device's public encryption key (base64url), used to encrypt payloads. */
    p256dh: text("p256dh").notNull(),

    /** Device's authentication secret (base64url), used to encrypt payloads. */
    auth: text("auth").notNull(),

    /** Browser user agent at subscription time, to label the device for the member. */
    userAgent: text("user_agent"),

    /** When the subscription was registered. */
    createdAt: createdAt(),

    /** Last successful delivery. Stale subscriptions can be pruned. */
    lastUsedAt: timestamptz("last_used_at"),
  },
  (t) => [index("push_subscriptions_user_idx").on(t.userId)],
);

/**
 * A request that needs a parent's decision: a calendar event a child
 * proposed, extra time, or a handle change.
 */
export const approvals = pgTable(
  "approvals",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the request belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** What is being requested. Determines the shape of `payload`. */
    kind: approvalKindEnum("kind").notNull(),

    /** Request details as JSON, validated per `kind` (e.g. the proposed event, or the new handle). */
    payload: jsonb("payload").notNull(),

    /** Member who asked (or on whose behalf the agent asked). */
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),

    /** `pending` until a parent approves or denies it. */
    status: approvalStatusEnum("status").notNull().default("pending"),

    /** Parent who decided. */
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),

    /** When the decision was made. Null while pending. */
    decidedAt: timestamptz("decided_at"),

    /** When the request was made. */
    createdAt: createdAt(),
  },
  (t) => [index("approvals_family_status_idx").on(t.familyId, t.status)],
);

/**
 * Settings for an external service the family uses (model provider, CalDAV,
 * search, image or TTS). Secrets are stored encrypted, never in plain text.
 */
export const integrations = pgTable(
  "integrations",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family that configured the service. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Which kind of service this is. */
    kind: integrationKindEnum("kind").notNull(),

    /**
     * The service's settings (URLs, API keys, passwords) as JSON, encrypted
     * with the server's encryption key and stored as base64 ciphertext.
     */
    configEncrypted: text("config_encrypted").notNull(),

    /** When the integration was added. */
    createdAt: createdAt(),

    /** When the settings were last changed. */
    updatedAt: updatedAt(),
  },
  (t) => [index("integrations_family_kind_idx").on(t.familyId, t.kind)],
);
