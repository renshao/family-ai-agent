/**
 * Chat (PLAN.md §5): conversations, membership, messages, mentions,
 * attachments, emoji reactions and reply-thread followers.
 *
 * The `audience` column on messages is the basis of the visibility rule
 * (PLAN.md §5, "Visibility rule"): a message may enter the agent's context in
 * a conversation only if everyone currently present was in its audience.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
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
import { agentTurns } from "./agent.ts";
import { createdAt, primaryId, timestamptz } from "./columns.ts";
import {
  agentModeEnum,
  reactionKindEnum,
  attachmentKindEnum,
  attachmentModerationStatusEnum,
  attachmentSourceEnum,
  conversationKindEnum,
  mentionedKindEnum,
  messageStatusEnum,
  senderKindEnum,
} from "./enums.ts";
import { families, users } from "./family.ts";

/** A conversation: a family group chat, or one member's private chat with the agent. */
export const conversations = pgTable(
  "conversations",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the conversation belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** `group` (several members, agent joins on @mention) or `agent_dm` (one member and the agent). */
    kind: conversationKindEnum("kind").notNull(),

    /** Title shown in the conversation list. Null for agent DMs, which show the agent's name. */
    title: text("title"),

    /** In groups: reply only when @mentioned, or to every message. Agent DMs always reply. */
    agentMode: agentModeEnum("agent_mode").notNull().default("mention"),

    /**
     * Member who created the conversation. For an `agent_dm` this is also its
     * owner: the one member who chats with the agent there (see the unique
     * index below).
     */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),

    /** Time of the newest message; sorts the conversation list. Null until the first message. */
    lastMessageAt: timestamptz("last_message_at"),

    /** When the conversation was archived (hidden from the list). Null while active. */
    archivedAt: timestamptz("archived_at"),

    /** When the conversation was created. */
    createdAt: createdAt(),
  },
  (t) => [
    index("conversations_family_last_message_idx").on(t.familyId, t.lastMessageAt),
    // Every member has exactly one agent DM. Enforced here, not only in code,
    // so two devices opening the app at once can never create two of them
    // (creation uses INSERT ... ON CONFLICT DO NOTHING against this index).
    uniqueIndex("conversations_agent_dm_owner_idx")
      .on(t.createdBy)
      .where(sql`${t.kind} = 'agent_dm'`),
  ],
);

/**
 * Who is in a conversation, past and present. Leaving sets `left_at` instead
 * of deleting the row, so earlier audiences stay explainable.
 */
export const conversationMembers = pgTable(
  "conversation_members",
  {
    /** The conversation. */
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),

    /** The member. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** Family of both, repeated here so every query can be scoped by family. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** When the member joined. */
    joinedAt: timestamptz("joined_at").notNull().defaultNow(),

    /** When the member left. Null while they are a current member. */
    leftAt: timestamptz("left_at"),

    /** Newest message the member has seen; drives unread counts. */
    lastReadMessageId: uuid("last_read_message_id").references((): AnyPgColumn => messages.id, {
      onDelete: "set null",
    }),

    /** Whether the member muted push notifications for this conversation. */
    muted: boolean("muted").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index("conversation_members_user_idx").on(t.userId),
  ],
);

/** A chat message from a member, the agent or the system. */
export const messages = pgTable(
  "messages",
  {
    /** UUIDv7 primary key. Time-ordered, so it also sorts messages chronologically. */
    id: primaryId(),

    /** Family the message belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Conversation the message was posted in. */
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),

    /** Who wrote it: a member (`user`), the family's agent, or the server (`system`). */
    senderKind: senderKindEnum("sender_kind").notNull(),

    /** The member who wrote it. Set if and only if `sender_kind` is `user`. */
    senderUserId: uuid("sender_user_id").references(() => users.id, { onDelete: "set null" }),

    /** For agent replies and system notices: the agent turn that produced the message. */
    turnId: uuid("turn_id").references((): AnyPgColumn => agentTurns.id, { onDelete: "set null" }),

    /** Message text. Mentions are stored as `<@uuid>` tokens and rendered as @handles. */
    body: text("body").notNull(),

    /** Lifecycle: `pending` → `visible` or `blocked`; authors can set `deleted` (hidden). */
    status: messageStatusEnum("status").notNull().default("visible"),

    /**
     * Ids of the human members present when the message was sent. Visibility
     * rule: the message may enter the agent's context only if this array
     * contains every current member (`audience @> current_member_ids`).
     */
    audience: uuid("audience").array().notNull(),

    /**
     * Root of the reply thread this message belongs to; null for a message in
     * the main timeline. Threads are one level deep, like Slack's: the root is
     * always a top-level message (its own `parent_message_id` is null) in the
     * same conversation and family. The posting service enforces that; no
     * code path sets this column yet.
     *
     * No `ON DELETE` action: messages are hidden (`status`), never deleted on
     * their own, and `set null` would silently turn replies into top-level
     * messages. Deleting a conversation still removes every message in it.
     */
    parentMessageId: uuid("parent_message_id").references((): AnyPgColumn => messages.id),

    /** When the message was sent. */
    createdAt: createdAt(),

    /** When the author last edited the message. Null if never edited. */
    editedAt: timestamptz("edited_at"),
  },
  (t) => [
    // Main read path: a conversation's messages in order (ids are time-ordered).
    index("messages_conversation_idx").on(t.conversationId, t.id),
    // Thread read path: a root's replies in order, and reply counts per root.
    // Partial, because most messages are top-level and never looked up here.
    index("messages_parent_idx")
      .on(t.parentMessageId, t.id)
      .where(sql`${t.parentMessageId} IS NOT NULL`),
    check(
      "messages_sender_user_matches_kind",
      sql`(${t.senderKind} = 'user') = (${t.senderUserId} IS NOT NULL)`,
    ),
  ],
);

/** One @mention inside a message, so "messages that mention me" and agent triggers are cheap to find. */
export const messageMentions = pgTable(
  "message_mentions",
  {
    /** The message containing the mention. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),

    /** Family of the message, for family-scoped queries. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Whether a member or the agent was mentioned. */
    mentionedKind: mentionedKindEnum("mentioned_kind").notNull(),

    /** Id of the mentioned user or agent (polymorphic, so not a foreign key). */
    mentionedId: uuid("mentioned_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.mentionedKind, t.mentionedId] }),
    index("message_mentions_mentioned_idx").on(t.mentionedId),
  ],
);

/** An image or audio file attached to a message, uploaded or generated by a tool. */
export const attachments = pgTable(
  "attachments",
  {
    /** UUIDv7 primary key. */
    id: primaryId(),

    /** Family the attachment belongs to. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** Message the file is attached to. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),

    /** `image` or `audio`. */
    kind: attachmentKindEnum("kind").notNull(),

    /** `upload` (from a member) or `generated` (by the image or TTS tool). */
    source: attachmentSourceEnum("source").notNull(),

    /** Location of the file in storage (a path or object key, never a public URL). */
    storageKey: text("storage_key").notNull(),

    /** MIME type, e.g. "image/png". */
    mime: text("mime").notNull(),

    /** File size in bytes. */
    bytes: bigint("bytes", { mode: "number" }).notNull(),

    /** Moderation state. `pending` attachments are never served to anyone. */
    moderationStatus: attachmentModerationStatusEnum("moderation_status")
      .notNull()
      .default("pending"),

    /** When the attachment was stored. */
    createdAt: createdAt(),
  },
  (t) => [index("attachments_message_idx").on(t.messageId)],
);

/**
 * One member's emoji reaction on a message. A member can add several
 * different reactions to one message, but each one only once.
 *
 * Shaped for two kinds of reaction (see `REACTION_KINDS`): a curated unicode
 * emoji now, and a family's own custom emoji later. Exactly one of `emoji`
 * and `custom_emoji_id` is set, matching `kind`. Which emoji are allowed is
 * checked by the server against `REACTION_EMOJI`, not here, so the allowlist
 * can later become a per-family setting without a migration.
 */
export const messageReactions = pgTable(
  "message_reactions",
  {
    /** UUIDv7 primary key. A surrogate key, so what identifies a reaction can grow new kinds. */
    id: primaryId(),

    /** Family of the message, for family-scoped queries. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /** The message reacted to. Reactions are only accepted on visible messages. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),

    /** The member who reacted. Only human members react; the agent does not. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** `unicode` today; `custom` once families can upload their own emoji. */
    kind: reactionKindEnum("kind").notNull(),

    /** The emoji for a `unicode` reaction, exactly as listed in `REACTION_EMOJI`. Null otherwise. */
    emoji: text("emoji"),

    /**
     * For a future `custom` reaction: the family's custom emoji. Null for
     * `unicode`. The foreign key (composite with `family_id`, so a reaction
     * can never use another family's emoji) arrives with the `custom_emoji`
     * table.
     */
    customEmojiId: uuid("custom_emoji_id"),

    /** When the reaction was added. */
    createdAt: createdAt(),
  },
  (t) => [
    // Exactly one of the two payload columns, matching `kind`. Written as
    // "is unicode" equalities so they stay correct, unchanged, once `custom`
    // is added to the enum (a literal 'custom' can't be referenced before).
    check("message_reactions_emoji_matches_kind", sql`(${t.kind} = 'unicode') = (${t.emoji} IS NOT NULL)`),
    check(
      "message_reactions_custom_matches_kind",
      sql`(${t.kind} = 'unicode') = (${t.customEmojiId} IS NULL)`,
    ),
    // One of each reaction per member per message, which makes adding a
    // reaction idempotent (INSERT ... ON CONFLICT DO NOTHING). One partial
    // index per kind, each keyed on the column that kind uses. Both also
    // serve "reactions for these messages" lookups by `message_id`.
    uniqueIndex("message_reactions_unicode_idx")
      .on(t.messageId, t.userId, t.emoji)
      .where(sql`${t.emoji} IS NOT NULL`),
    uniqueIndex("message_reactions_custom_idx")
      .on(t.messageId, t.userId, t.customEmojiId)
      .where(sql`${t.customEmojiId} IS NOT NULL`),
  ],
);

/**
 * Members following a reply thread. Followers get push notifications for new
 * replies (instead of the whole conversation), and unread replies in threads
 * they follow count toward the conversation's unread badge.
 *
 * A member follows a thread when they post its root, reply in it, or are
 * @mentioned in it.
 */
export const threadFollowers = pgTable(
  "thread_followers",
  {
    /** The thread's root message (always a top-level message). */
    rootMessageId: uuid("root_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),

    /** The following member. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** Family of the thread, repeated here so every query can be scoped by family. */
    familyId: uuid("family_id")
      .notNull()
      .references(() => families.id, { onDelete: "cascade" }),

    /**
     * Newest reply in this thread the member has seen; drives the thread's
     * unread count. Null until they open the thread. Kept separately from
     * `conversation_members.last_read_message_id` because replies interleave
     * in time with the main timeline.
     */
    lastReadReplyId: uuid("last_read_reply_id").references((): AnyPgColumn => messages.id, {
      onDelete: "set null",
    }),

    /** Whether the member muted push notifications for this thread. */
    muted: boolean("muted").notNull().default(false),

    /** When the member started following the thread. */
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.rootMessageId, t.userId] }),
    // "Threads I follow" (unread badge per conversation).
    index("thread_followers_user_idx").on(t.userId),
  ],
);
