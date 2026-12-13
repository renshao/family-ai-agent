/**
 * Reading and writing `message_mentions` rows, the indexed copy of the
 * `<@uuid>` tokens in a message body (so "was the agent mentioned?" and
 * "messages that mention me" are cheap queries).
 */
import { mentionToken, type Mention } from "@family-ai/shared";
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { messageMentions } from "../db/schema/index.ts";
import type { MessageRow } from "./types.ts";

/**
 * Loads the mentions of several messages.
 *
 * @returns Map from message id to its mentions, ordered by first appearance
 *   in the body. Messages without mentions are absent from the map.
 */
export async function loadMentions(
  db: DbOrTx,
  rows: ReadonlyArray<Pick<MessageRow, "id" | "body">>,
): Promise<Map<string, Mention[]>> {
  const result = new Map<string, Mention[]>();
  if (rows.length === 0) return result;
  const mentionRows = await db
    .select()
    .from(messageMentions)
    .where(
      inArray(
        messageMentions.messageId,
        rows.map((r) => r.id),
      ),
    );
  for (const row of rows) {
    const own = mentionRows
      .filter((m) => m.messageId === row.id)
      .map((m): Mention => ({ kind: m.mentionedKind, id: m.mentionedId }))
      .sort((a, b) => row.body.indexOf(mentionToken(a.id)) - row.body.indexOf(mentionToken(b.id)));
    if (own.length > 0) result.set(row.id, own);
  }
  return result;
}

/**
 * Replaces a message's mention rows with `mentions`.
 *
 * @param familyId The message's family (every row carries it for scoping).
 */
export async function writeMentions(
  db: DbOrTx,
  messageId: string,
  familyId: string,
  mentions: readonly Mention[],
): Promise<void> {
  await db.delete(messageMentions).where(eq(messageMentions.messageId, messageId));
  if (mentions.length === 0) return;
  await db
    .insert(messageMentions)
    .values(mentions.map((m) => ({ messageId, familyId, mentionedKind: m.kind, mentionedId: m.id })));
}
