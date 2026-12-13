/**
 * Policy and context (PLAN.md §5–6): member policies, temporary grants,
 * parent-entered family facts, and rolling conversation summaries.
 */
import { index, integer, jsonb, pgTable, text, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { conversations, messages } from "./chat.ts";
import { createdAt, primaryId, timestamptz, updatedAt } from "./columns.ts";
import { factSourceEnum, policyGrantKindEnum } from "./enums.ts";
import { families, users } from "./family.ts";
import { approvals } from "./plumbing.ts";

/**
 * A member's policy: access limits, content rules, behaviour, tools and
 * oversight (PLAN.md §6.1). Each user points at one via `users.policy_id`.
 */
export const policies = pgTable(
  "policies",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the policy belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Label shown to parents, e.g. "Kid default". */
    name: text("name").notNull(),

    /** Revision number, incremented on every edit so agent turns can cite the exact version. */
    version: integer("version").notNull().default(1),

    /**
     * The policy itself, validated by the `PolicyConfig` zod schema (build
     * step 3) on every write and read. Includes its own `schemaVersion`.
     */
    config: jsonb("config").notNull(),

    /** When the policy was created. */
    createdAt: createdAt(),

    /** When the policy was last edited. */
    updatedAt: updatedAt(),
  },
  (t) => [index("policies_family_idx").on(t.familyId)],
);

/**
 * A temporary, parent-approved loosening of a member's access limits (e.g. 10
 * extra turns tonight). Grants change only access limits, never content rules,
 * and the member's policy itself is never modified.
 */
export const policyGrants = pgTable(
  "policy_grants",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family of the member. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Member who receives the grant. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** `extra_turns` (more agent turns today) or `extra_time` (quiet hours start later). */
    kind: policyGrantKindEnum("kind").notNull(),

    /** Size of the grant: a number of turns for `extra_turns`, minutes for `extra_time`. */
    amount: integer("amount").notNull(),

    /** When the grant stops applying. */
    expiresAt: timestamptz("expires_at").notNull(),

    /** The approved request that created the grant, if it came from one. */
    approvalId: uuid("approval_id").references((): AnyPgColumn => approvals.id, {
      onDelete: "set null",
    }),

    /** When the grant was created. */
    createdAt: createdAt(),
  },
  (t) => [index("policy_grants_user_idx").on(t.userId, t.expiresAt)],
);

/**
 * Something the agent knows about the family (e.g. "Soccer practice is on
 * Tuesdays"). Like messages, a fact enters the agent's context only in
 * conversations where everyone present is in its `audience`.
 */
export const familyFacts = pgTable(
  "family_facts",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the fact is about. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The fact, in plain language, as it will be shown to the agent. */
    content: text("content").notNull(),

    /** Free-form grouping for the parent's editor, e.g. "schedule" or "health". */
    category: text("category").notNull().default("general"),

    /**
     * Ids of the members allowed to know this fact. The fact may enter the
     * agent's context only if this array contains every current member
     * (`audience @> current_member_ids`).
     */
    audience: uuid("audience").array().notNull(),

    /** `parent` (typed in the profile editor) or `learned` (by the agent, post-MVP). */
    source: factSourceEnum("source").notNull().default("parent"),

    /** For learned facts: the message the fact came from. */
    sourceMessageId: uuid("source_message_id").references(() => messages.id, {
      onDelete: "set null",
    }),

    /** Member who created the fact. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),

    /** When the fact was created. */
    createdAt: createdAt(),

    /** When the fact was last edited. */
    updatedAt: updatedAt(),
  },
  (t) => [index("family_facts_family_idx").on(t.familyId)],
);

/**
 * A rolling summary of a conversation's older messages, written by a
 * background job so the agent's context stays small. The newest row wins.
 */
export const conversationSummaries = pgTable(
  "conversation_summaries",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family of the conversation. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Conversation being summarized. */
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),

    /** Newest message covered by the summary; later messages are sent to the model verbatim. */
    upToMessageId: uuid("up_to_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),

    /** The summary text. */
    summary: text("summary").notNull(),

    /** When the summary was written. */
    createdAt: createdAt(),
  },
  (t) => [index("conversation_summaries_conversation_idx").on(t.conversationId, t.createdAt)],
);
