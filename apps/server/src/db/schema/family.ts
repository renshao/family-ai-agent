/**
 * Family and people (PLAN.md §5): families, their members, invites, the
 * family's agent, and the per-family handle registry.
 *
 * `users` doubles as better-auth's user model (see `src/auth/auth.ts` for the
 * field mapping), so one row is both the login identity and the family member.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { citext, createdAt, primaryId, timestamptz, updatedAt } from "./columns.ts";
import { handleOwnerKindEnum, roleEnum, userStatusEnum } from "./enums.ts";
import { policies } from "./policy.ts";

/** A family: the closed space that holds its members, conversations and agent. */
export const families = pgTable("families", {
  /** UUIDv7 primary key. */
  id: primaryId(),

  /** Family name shown in the app, e.g. on the invite screen. */
  name: text("name").notNull(),

  /**
   * IANA time zone (e.g. "America/Los_Angeles"). Quiet hours, daily limits
   * and `usage_daily.local_date` are all computed in this zone.
   */
  timezone: text("timezone").notNull(),

  /** When the family was created. */
  createdAt: createdAt(),
});

/**
 * A family member. Also better-auth's `user` model: better-auth reads and
 * writes `email`, `emailVerified`, `displayName` (its `name`), `avatarUrl`
 * (its `image`), `createdAt` and `updatedAt`.
 */
export const users = pgTable(
  "users",
  {
    /** UUIDv7 primary key; also the better-auth user id. */
    id: primaryId(),

    /** Family this member belongs to. A user belongs to exactly one family. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /**
     * The member's @handle, unique within the family. Copied from
     * `family_handles`, which is the registry that enforces uniqueness across
     * both users and agents.
     */
    handle: citext("handle").notNull(),

    /** Name shown in chat. Mapped to better-auth's `name` field. */
    displayName: text("display_name").notNull(),

    /**
     * Sign-in email for magic links. better-auth requires an email on every
     * user, so members without one (teens and kids) get a unique placeholder
     * on the reserved `.invalid` domain (see `NO_EMAIL_DOMAIN`); magic links
     * are never sent to those addresses.
     */
    email: text("email").notNull().unique(),

    /** Whether the email has been confirmed by a magic-link sign-in. Managed by better-auth. */
    emailVerified: boolean("email_verified").notNull().default(false),

    /** Avatar image URL, or null for the default avatar. Mapped to better-auth's `image` field. */
    avatarUrl: text("avatar_url"),

    /** Family role. Drives default policies and the hard floors for minors. */
    role: roleEnum("role").notNull(),

    /** Whether this member can manage the family (invites, settings). Only parents may be admins. */
    isAdmin: boolean("is_admin").notNull().default(false),

    /**
     * The member's own policy (PLAN.md §6). Null until the policy engine
     * (build step 3) assigns role defaults; until then the agent is not
     * enabled for anyone.
     */
    policyId: uuid("policy_id").references((): AnyPgColumn => policies.id, {
      onDelete: "set null",
    }),

    /** `suspended` members keep their data but cannot sign in or use the app. */
    status: userStatusEnum("status").notNull().default("active"),

    /** When the member joined. */
    createdAt: createdAt(),

    /** Last profile change. Managed by better-auth for auth fields; bump it on other edits. */
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_family_handle_idx").on(t.familyId, t.handle),
    // Hard rule: admin rights are for parents only, whatever the app code does.
    check("users_admin_is_parent", sql`NOT ${t.isAdmin} OR ${t.role} = 'parent'`),
  ],
);

/**
 * A pending invitation to join a family. Signup is invite-only: an account can
 * only be created by redeeming one of these.
 */
export const invites = pgTable(
  "invites",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the invitee will join. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Role the invitee will have. */
    role: roleEnum("role").notNull(),

    /** Handle chosen by the inviter (parents set kids' handles). Claimed when the invite is accepted. */
    handle: citext("handle").notNull(),

    /** Display name chosen by the inviter. */
    displayName: text("display_name").notNull(),

    /**
     * Whether the invitee becomes a family admin. Only the bootstrap invite
     * (the first parent) sets this; admins can promote other parents later.
     */
    grantsAdmin: boolean("grants_admin").notNull().default(false),

    /**
     * SHA-256 of the secret token in the invite link (hex). The token itself is
     * never stored, so a database leak cannot be used to join a family.
     */
    tokenHash: text("token_hash").notNull().unique(),

    /** Who created the invite. Null for the bootstrap invite created from the command line. */
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),

    /** After this time the invite can no longer be redeemed. */
    expiresAt: timestamptz("expires_at").notNull(),

    /** When the invite was redeemed. Non-null means used; an invite works only once. */
    usedAt: timestamptz("used_at"),

    /** The account created by redeeming this invite. */
    usedBy: uuid("used_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),

    /** When the invite was created. */
    createdAt: createdAt(),
  },
  (t) => [
    index("invites_family_idx").on(t.familyId),
    check("invites_admin_is_parent", sql`NOT ${t.grantsAdmin} OR ${t.role} = 'parent'`),
  ],
);

/**
 * A one-time link that signs an existing member in on another device, so that
 * device can save its own passkey (PLAN.md §9.1). A member makes one for
 * themselves ("add another device"), or an admin parent makes one for a teen
 * or kid who has lost access. Unlike an invite it never creates an account.
 *
 * Rows are kept after use: they are the record parents see of when a child's
 * account gained a device, and by whom.
 */
export const deviceLinks = pgTable(
  "device_links",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family of the member the link signs in as. Every query scopes by it. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The member whose account the link signs in to. */
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),

    /**
     * Who made the link: the member themselves, or an admin parent making a
     * recovery link for a teen or kid. Null if that person was later deleted.
     */
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),

    /**
     * SHA-256 of the secret token in the link (hex). The token itself is never
     * stored, so a database leak cannot be used to sign in.
     */
    tokenHash: text("token_hash").notNull().unique(),

    /** After this time the link no longer works (minutes after creation, see `devices/links.ts`). */
    expiresAt: timestamptz("expires_at").notNull(),

    /** When the link was used to sign a device in. Non-null means used; a link works only once. */
    usedAt: timestamptz("used_at"),

    /**
     * When the link was cancelled without being used, because the member made
     * a newer one (only the newest link works). Null while still usable or once used.
     */
    revokedAt: timestamptz("revoked_at"),

    /** When the link was made. */
    createdAt: createdAt(),
  },
  (t) => [index("device_links_user_idx").on(t.familyId, t.userId)],
);

/** The family's AI agent. The MVP has one per family. */
export const agents = pgTable(
  "agents",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the agent serves. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The agent's @handle, registered in `family_handles` like a member's. */
    handle: citext("handle").notNull(),

    /** Name shown in chat. */
    name: text("name").notNull(),

    /** Avatar image URL, or null for the default agent avatar. */
    avatarUrl: text("avatar_url"),

    /**
     * Personality instructions written by parents. Added to the system prompt
     * but always below the safety and policy instructions, which it cannot override.
     */
    personaPrompt: text("persona_prompt").notNull().default(""),

    /** When the agent was created. */
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("agents_family_handle_idx").on(t.familyId, t.handle)],
);

/**
 * Registry of every @handle in a family, for users and agents alike. Its
 * primary key makes a handle unique within a family (never globally), so
 * nobody can look up a child across families.
 */
export const familyHandles = pgTable(
  "family_handles",
  {
    /** Family the handle belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The handle, case-insensitive. Format rules live in `@family-ai/shared` (`HandleSchema`). */
    handle: citext("handle").notNull(),

    /** Whether `owner_id` points at `users` or `agents`. */
    ownerKind: handleOwnerKindEnum("owner_kind").notNull(),

    /**
     * Id of the owning user or agent. Not a foreign key because it can point at
     * either table; the code that deletes users or agents also deletes the handle.
     */
    ownerId: uuid("owner_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.familyId, t.handle] }),
    // One handle per owner.
    uniqueIndex("family_handles_owner_idx").on(t.ownerKind, t.ownerId),
  ],
);
