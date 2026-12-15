/**
 * Messages: posting (by members, the agent and the system), status changes,
 * hiding, history pages and read markers.
 *
 * Seams for the agent loop (build step 2):
 * - {@link postMessage}: insert an agent or system message (any status, with
 *   a `turnId`), stamped with the right audience, and announce it.
 * - {@link updateMessage}: move a pending reply to `visible` or `blocked`
 *   (or replace its body) and announce the change.
 * - Streaming: publish `message.delta` and `agent.typing` events yourself via
 *   `chat.realtime.publishToConversation(conversationId, event)`.
 */
import {
  encodeMentions,
  MESSAGE_BODY_MAX_LENGTH,
  type MessagePage,
  type MessageStatus,
  type SenderKind,
} from "@family-ai/shared";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { listedAttachments, toMessageAttachment } from "../attachments/service.ts";
import { conversationMembers, conversations, messages } from "../db/schema/index.ts";
import { requireMembership, currentMemberIds } from "./conversations.ts";
import { loadDirectory } from "./directory.ts";
import { ChatError, notFound } from "./errors.ts";
import { loadMentions, writeMentions } from "./mentions.ts";
import { loadReactions } from "./reactions.ts";
import { toChatMessage } from "./serialize.ts";
import type { ChatServices } from "./services.ts";
import type { Actor, ConversationRow, StoredMessage } from "./types.ts";

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

/** Input for {@link postMessage}. */
export type PostMessageInput = {
  /** Family of the conversation. Must come from trusted server state, never from client input. */
  familyId: string;
  /** Conversation to post in. */
  conversationId: string;
  /** `user`, `agent` or `system`. */
  senderKind: SenderKind;
  /** The posting member; required for `user`, must be omitted otherwise. */
  senderUserId?: string | null;
  /** The agent turn that produced this message (agent replies and turn notices). */
  turnId?: string | null;
  /**
   * The text. Typed `@handle`s are turned into `<@uuid>` tokens for active
   * family members and the agent; existing tokens are re-validated against
   * the family directory. Must be at most `MESSAGE_BODY_MAX_LENGTH` after encoding.
   */
  body: string;
  /**
   * Initial status; default `visible`. The agent loop posts `pending` for a
   * reply that is still being generated or moderated (clients show a
   * placeholder) and reveals it later with {@link updateMessage}.
   */
  status?: MessageStatus;
};

/**
 * Inserts a message and announces it. The general seam used for member
 * messages (via {@link postUserMessage}) and for agent and system messages.
 *
 * Steps, all inside one transaction:
 * 1. Lock the conversation row (family-scoped; archived conversations are
 *    refused). The lock serializes this post against membership changes.
 * 2. Audience = ids of the CURRENT human members (`left_at IS NULL`). This is
 *    the visibility rule's input (PLAN.md §5): the message may later enter the
 *    agent's context only while everyone present was in this audience.
 * 3. A member sender must be in that audience (they must be a current member).
 * 4. Resolve mentions against the family directory and store the body with
 *    `<@uuid>` tokens, plus one `message_mentions` row per mention.
 * 5. Bump `conversations.last_message_at` (sorts the conversation list).
 *
 * After commit (best effort, never undoing the post):
 * 6. Publish `message.created` to current members (body only if visible).
 * 7. If visible, send push notifications (fire-and-forget).
 *
 * @returns The stored message, with mentions.
 * @throws ChatError `not_found` if the conversation is not in `familyId`, is
 *   archived, or the member sender is not a current member;
 *   `invalid_request` if the encoded body is too long.
 */
export async function postMessage(chat: ChatServices, input: PostMessageInput): Promise<StoredMessage> {
  const senderUserId = input.senderKind === "user" ? (input.senderUserId ?? null) : null;
  if (input.senderKind === "user" && !senderUserId) throw new Error("User messages need senderUserId.");

  const { message, conversation } = await chat.db.transaction(async (tx) => {
    // Step 1: family-scoped, locked lookup.
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.familyId, input.familyId),
          isNull(conversations.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!conversation) throw notFound();

    // Step 2: audience = the humans present right now.
    const audience = await currentMemberIds(tx, conversation.id);

    // Step 3: a member can only post where they currently belong.
    if (senderUserId && !audience.includes(senderUserId)) throw notFound();

    // Step 4: mentions, validated against this family's directory only.
    const directory = await loadDirectory(tx, input.familyId);
    const { body, mentions } = encodeMentions(input.body, directory);
    if (body.length > MESSAGE_BODY_MAX_LENGTH) {
      throw new ChatError("invalid_request", "That message is too long.");
    }

    const [row] = await tx
      .insert(messages)
      .values({
        familyId: input.familyId,
        conversationId: conversation.id,
        senderKind: input.senderKind,
        senderUserId,
        turnId: input.turnId ?? null,
        body,
        status: input.status ?? "visible",
        audience,
      })
      .returning();
    if (!row) throw new Error("Message insert returned no row.");
    await writeMentions(tx, row.id, input.familyId, mentions);

    // Step 5: conversation ordering.
    await tx
      .update(conversations)
      .set({ lastMessageAt: row.createdAt })
      .where(eq(conversations.id, conversation.id));

    return { message: { ...row, mentions }, conversation: { ...conversation, lastMessageAt: row.createdAt } };
  });

  // Steps 6–7: announce. Failures here are logged; the message is saved.
  await publishSafely(chat, conversation.id, { type: "message.created", message: toChatMessage(message) });
  if (message.status === "visible") chat.notifier.notifyVisibleMessage(message, conversation);
  return message;
}

/**
 * Posts a member's message: checks membership, stores it via
 * {@link postMessage} (always `visible`), then calls the `onUserMessage`
 * hook without waiting for it.
 *
 * @param body The text as typed (already validated by `PostMessageRequest`).
 * @throws ChatError `not_found` if the actor is not a current member.
 */
export async function postUserMessage(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  body: string,
): Promise<StoredMessage> {
  // Friendly early check; postMessage re-checks under the lock.
  const { conversation } = await requireMembership(chat.db, actor, conversationId);
  const message = await postMessage(chat, {
    familyId: actor.familyId,
    conversationId: conversation.id,
    senderKind: "user",
    senderUserId: actor.id,
    body,
  });
  runOnUserMessage(chat, message, { ...conversation, lastMessageAt: message.createdAt });
  return message;
}

/**
 * Fires the agent-loop hook. Fire-and-forget by design: whatever the hook
 * does (or throws) can never fail or delay the member's POST.
 */
function runOnUserMessage(chat: ChatServices, message: StoredMessage, conversation: ConversationRow) {
  const hook = chat.onUserMessage;
  if (!hook) return;
  queueMicrotask(() => {
    Promise.resolve()
      .then(() => hook(message, conversation, chat))
      .catch((error: unknown) => console.error(`onUserMessage failed for message ${message.id}.`, error));
  });
}

// ---------------------------------------------------------------------------
// Changing messages
// ---------------------------------------------------------------------------

/** Input for {@link updateMessage}. */
export type UpdateMessageInput = {
  /** Family of the message; must come from trusted server state. */
  familyId: string;
  /** The message to change. */
  messageId: string;
  /** New status, e.g. `visible` after output moderation passed, or `blocked`. */
  status?: MessageStatus;
  /** New body (re-encoded for mentions like {@link postMessage}). */
  body?: string;
  /** Set `edited_at` (an author edit). Leave false when the agent finalizes its own reply. */
  markEdited?: boolean;
};

/**
 * Changes a message's status and/or body and announces it.
 *
 * Publishes `message.updated` (body only if the new status is `visible`). If
 * the message just became visible (e.g. a pending agent reply passed output
 * moderation), members are push-notified as for a new message.
 *
 * @returns The updated message.
 * @throws ChatError `not_found` if the message is not in `familyId`.
 */
export async function updateMessage(chat: ChatServices, input: UpdateMessageInput): Promise<StoredMessage> {
  const { before, after, conversation } = await chat.db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.id, input.messageId), eq(messages.familyId, input.familyId)))
      .for("update")
      .limit(1);
    if (!before) throw notFound("Message");

    let body = before.body;
    let mentions = (await loadMentions(tx, [before])).get(before.id) ?? [];
    if (input.body !== undefined) {
      const encoded = encodeMentions(input.body, await loadDirectory(tx, input.familyId));
      if (encoded.body.length > MESSAGE_BODY_MAX_LENGTH) {
        throw new ChatError("invalid_request", "That message is too long.");
      }
      body = encoded.body;
      mentions = encoded.mentions;
      await writeMentions(tx, before.id, input.familyId, mentions);
    }

    const [row] = await tx
      .update(messages)
      .set({
        body,
        status: input.status ?? before.status,
        ...(input.markEdited ? { editedAt: sql`now()` } : {}),
      })
      .where(eq(messages.id, before.id))
      .returning();
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, before.conversationId), eq(conversations.familyId, input.familyId)))
      .limit(1);
    if (!row || !conversation) throw notFound("Message");
    // Files the agent attached to its reply (e.g. a generated image) are
    // listed once the message is visible; toChatMessage() drops them otherwise.
    const files = (await listedAttachments(tx, input.familyId, [row.id])).get(row.id) ?? [];
    // Reactions survive a body change; toChatMessage() drops them if the message is no longer visible.
    const reactions = (await loadReactions(tx, input.familyId, [row.id])).get(row.id) ?? [];
    return {
      before,
      after: { ...row, mentions, attachments: files.map(toMessageAttachment), reactions },
      conversation,
    };
  });

  await publishSafely(chat, conversation.id, { type: "message.updated", message: toChatMessage(after) });
  if (before.status !== "visible" && after.status === "visible") {
    chat.notifier.notifyVisibleMessage(after, conversation);
  }
  return after;
}

/**
 * Hides one of the actor's own messages (`status = deleted`, PLAN.md §9.3).
 * The row stays for the audit log; clients see a placeholder. Only visible
 * messages can be hidden, so a moderation verdict (`blocked`) is never
 * overwritten.
 *
 * @throws ChatError `not_found` (not a member, or no such message here),
 *   `forbidden` (someone else's message), `invalid_request` (not visible).
 */
export async function hideMessage(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  messageId: string,
): Promise<StoredMessage> {
  await requireMembership(chat.db, actor, conversationId);
  const [message] = await chat.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversationId),
        eq(messages.familyId, actor.familyId),
      ),
    )
    .limit(1);
  if (!message) throw notFound("Message");
  if (message.senderKind !== "user" || message.senderUserId !== actor.id) {
    throw new ChatError("forbidden", "You can only remove your own messages.");
  }
  if (message.status !== "visible") throw new ChatError("invalid_request", "That message can't be removed.");
  return updateMessage(chat, { familyId: actor.familyId, messageId, status: "deleted" });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * One page of a conversation's history, newest page first, messages oldest
 * first within the page. Cursor pagination on the time-ordered UUIDv7 id.
 *
 * Visibility: current members see the whole history of the conversation,
 * including messages from before they joined (PLAN.md §9.4). Bodies,
 * attachments and reactions of non-visible messages are stripped by
 * `toChatMessage()`.
 *
 * @throws ChatError `not_found` unless the actor is a current member.
 */
export async function listMessages(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  page: { before?: string | undefined; limit: number },
): Promise<MessagePage> {
  await requireMembership(chat.db, actor, conversationId);
  // Fetch one extra row to learn whether an older page exists.
  const rows = await chat.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.familyId, actor.familyId),
        page.before ? lt(messages.id, page.before) : undefined,
      ),
    )
    .orderBy(desc(messages.id))
    .limit(page.limit + 1);

  const hasMore = rows.length > page.limit;
  const pageRows = rows.slice(0, page.limit).reverse();
  const mentions = await loadMentions(chat.db, pageRows);
  // Attachments and reactions are only ever sent for visible messages, so only load those.
  const visibleIds = pageRows.filter((row) => row.status === "visible").map((row) => row.id);
  const files = await listedAttachments(chat.db, actor.familyId, visibleIds);
  const reactions = await loadReactions(chat.db, actor.familyId, visibleIds);
  return {
    messages: pageRows.map((row) =>
      toChatMessage({
        ...row,
        mentions: mentions.get(row.id) ?? [],
        attachments: (files.get(row.id) ?? []).map(toMessageAttachment),
        reactions: reactions.get(row.id) ?? [],
      }),
    ),
    nextCursor: hasMore ? (pageRows[0]?.id ?? null) : null,
  };
}

/**
 * Moves the actor's read marker forward to `messageId` and tells their
 * other devices (and the room) via a `read` event. Never moves it backwards,
 * so an old device catching up cannot resurrect unread counts.
 *
 * @throws ChatError `not_found` if the actor is not a member or the message is not in this conversation.
 */
export async function markRead(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  messageId: string,
): Promise<void> {
  await requireMembership(chat.db, actor, conversationId);
  const [message] = await chat.db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversationId),
        eq(messages.familyId, actor.familyId),
      ),
    )
    .limit(1);
  if (!message) throw notFound("Message");

  const moved = await chat.db
    .update(conversationMembers)
    .set({ lastReadMessageId: messageId })
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, actor.id),
        sql`(${conversationMembers.lastReadMessageId} IS NULL OR ${conversationMembers.lastReadMessageId} < ${messageId})`,
      ),
    )
    .returning({ userId: conversationMembers.userId });
  if (moved.length === 0) return;
  await publishSafely(chat, conversationId, { type: "read", conversationId, userId: actor.id, messageId });
}

/** Publishes to a conversation, logging instead of throwing: the change is already saved. */
async function publishSafely(
  chat: ChatServices,
  conversationId: string,
  event: Parameters<ChatServices["realtime"]["publishToConversation"]>[1],
) {
  try {
    await chat.realtime.publishToConversation(conversationId, event);
  } catch (error) {
    console.error(`Realtime publish to ${conversationId} failed.`, error);
  }
}
