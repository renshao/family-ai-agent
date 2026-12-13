/**
 * Attachments (PLAN.md §5 `attachments`): recording generated files and
 * deciding who may see them.
 *
 * Visibility rule for files, checked by {@link findServableAttachment} on
 * every request (all must hold, otherwise "not found"):
 *  1. Same family as the caller (family scoping).
 *  2. The caller is a current member of the message's conversation.
 *  3. The message is `visible` (not pending, blocked or deleted), exactly as
 *     for message bodies.
 *  4. The attachment passed moderation (`allow` or `flag`). `pending` and
 *     `block` files are never served to anyone.
 */
import type { AttachmentKind, AttachmentModerationStatus, MessageAttachment } from "@family-ai/shared";
import { and, eq, inArray } from "drizzle-orm";
import { requireMembership } from "../chat/conversations.ts";
import { ChatError } from "../chat/errors.ts";
import type { Actor } from "../chat/types.ts";
import type { DbOrTx } from "../db/client.ts";
import { attachments, messages } from "../db/schema/index.ts";

/** An `attachments` row. */
export type AttachmentRow = typeof attachments.$inferSelect;

/** Moderation states whose files may be shown (a `flag` is shown and marked for parents). */
export const SERVABLE_MODERATION_STATUSES: readonly AttachmentModerationStatus[] = ["allow", "flag"];

/** Input for {@link recordAttachment}. */
export type NewAttachment = {
  /** Family of the message. Must come from trusted server state. */
  familyId: string;
  /** Message the file belongs to (e.g. the agent's reply). */
  messageId: string;
  /** `image` or `audio`. */
  kind: AttachmentKind;
  /** Where the bytes live (from the attachment store). */
  storageKey: string;
  /** Verified MIME type. */
  mime: string;
  /** File size in bytes. */
  bytes: number;
  /** Moderation outcome; only `allow`/`flag` files are ever served. */
  moderationStatus: AttachmentModerationStatus;
};

/**
 * Stores an attachment row (always `source = generated`: members can't
 * upload files yet).
 *
 * @returns The new row.
 */
export async function recordAttachment(db: DbOrTx, input: NewAttachment): Promise<AttachmentRow> {
  const [row] = await db
    .insert(attachments)
    .values({ ...input, source: "generated" })
    .returning();
  if (!row) throw new Error("Attachment insert returned no row.");
  return row;
}

/** Same-origin URL a client fetches an attachment from. */
export function attachmentUrl(id: string): string {
  return `/api/attachments/${id}`;
}

/** The client view of an attachment. */
export function toMessageAttachment(row: AttachmentRow): MessageAttachment {
  return { id: row.id, kind: row.kind, mime: row.mime, url: attachmentUrl(row.id) };
}

/**
 * Loads the images clients may see for some messages: generated images that
 * passed moderation. (Audio attachments are cached speech, fetched through
 * the speech route, so they are not listed on messages.)
 *
 * @param familyId Scope; rows from other families are never returned.
 * @returns Attachments per message id, oldest first.
 */
export async function listedAttachments(
  db: DbOrTx,
  familyId: string,
  messageIds: readonly string[],
): Promise<Map<string, AttachmentRow[]>> {
  const byMessage = new Map<string, AttachmentRow[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = await db
    .select()
    .from(attachments)
    .where(
      and(
        eq(attachments.familyId, familyId),
        inArray(attachments.messageId, [...messageIds]),
        eq(attachments.kind, "image"),
        inArray(attachments.moderationStatus, [...SERVABLE_MODERATION_STATUSES]),
      ),
    )
    .orderBy(attachments.id);
  for (const row of rows) {
    const list = byMessage.get(row.messageId) ?? [];
    list.push(row);
    byMessage.set(row.messageId, list);
  }
  return byMessage;
}

/**
 * Finds an attachment the caller may download, applying the visibility rule
 * in the module comment.
 *
 * @returns The row, or null in every case where the caller may not see it
 *   (deliberately indistinguishable from "doesn't exist").
 */
export async function findServableAttachment(
  db: DbOrTx,
  actor: Pick<Actor, "id" | "familyId">,
  attachmentId: string,
): Promise<AttachmentRow | null> {
  // Rule 1: family scoping on both the attachment and its message.
  const [found] = await db
    .select({ attachment: attachments, message: messages })
    .from(attachments)
    .innerJoin(messages, and(eq(messages.id, attachments.messageId), eq(messages.familyId, actor.familyId)))
    .where(and(eq(attachments.id, attachmentId), eq(attachments.familyId, actor.familyId)))
    .limit(1);
  if (!found) return null;

  // Rule 2: current members of the conversation only (throws not_found otherwise).
  try {
    await requireMembership(db, actor, found.message.conversationId);
  } catch (error) {
    if (error instanceof ChatError) return null;
    throw error;
  }
  // Rules 3 and 4: only cleared content on a visible message.
  if (found.message.status !== "visible") return null;
  if (!SERVABLE_MODERATION_STATUSES.includes(found.attachment.moderationStatus)) return null;
  return found.attachment;
}
