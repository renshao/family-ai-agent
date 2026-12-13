/**
 * The play button behind `POST /api/messages/:id/speech`: reads an agent
 * message aloud, synthesizing it once and caching the MP3 as an `audio`
 * attachment of the message, so later plays (by anyone in the conversation)
 * cost nothing.
 *
 * Why there is no second moderation: the audio says exactly the text the
 * caller can already read. That text passed output moderation before the
 * message became `visible`, and only visible messages are spoken. The speech
 * model gets no other input, so it adds no new content to check.
 */
import { and, asc, eq } from "drizzle-orm";
import { renderMentions, familyHandleMap } from "../agent/context.ts";
import { requireMembership } from "../chat/conversations.ts";
import { ChatError } from "../chat/errors.ts";
import type { DbOrTx } from "../db/client.ts";
import { attachments, families, messages } from "../db/schema/index.ts";
import { effectivePolicyForConversation } from "../policy/service.ts";
import { localDateFor } from "../policy/local-time.ts";
import { recordUsage } from "../policy/time-gate.ts";
import type { ToolServices } from "../tools/services.ts";
import { recordAttachment } from "./service.ts";

/** Why speech can't be served. */
export type SpeechErrorCode =
  /** No such visible agent message in a conversation the caller belongs to. */
  | "not_found"
  /** `tools.tts` is off for the people in this conversation. */
  | "forbidden"
  /** Speech isn't configured on this server, or the provider failed. */
  | "unavailable";

/** An expected failure of {@link speakMessage}, mapped to an HTTP status by the route. */
export class SpeechError extends Error {
  /** Machine-readable reason. */
  readonly code: SpeechErrorCode;

  constructor(code: SpeechErrorCode, message: string) {
    super(message);
    this.name = "SpeechError";
    this.code = code;
  }
}

/** Audio to play. */
export type SpokenMessage = {
  /** MP3 bytes. */
  data: Uint8Array;
  /** MIME type, "audio/mpeg". */
  mime: string;
};

/**
 * Syntheses in progress, by message id, so double taps (or two members
 * pressing play together) share one provider call and one cached file.
 * Per process; a rare race between server processes only costs a duplicate.
 */
const inFlight = new Map<string, Promise<SpokenMessage>>();

/**
 * Text for the speech model: mentions as plain names, and Markdown symbols
 * removed so they aren't read out.
 */
export function speakableText(body: string, handles: ReadonlyMap<string, string>): string {
  return renderMentions(body, handles)
    .replace(/@([a-z0-9_]+)/gi, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The speech for an agent message: the cached file, or a new synthesis.
 *
 * Steps:
 *  1. The message must be a visible agent message in the caller's family,
 *     in a conversation the caller currently belongs to (else `not_found`,
 *     the same answer whether or not it exists).
 *  2. `tools.tts` must be on in the merged policy of the conversation's
 *     current members (else `forbidden`): like every tool, it is offered
 *     only if everyone present is allowed it.
 *  3. A cached audio attachment is returned as is.
 *  4. Otherwise synthesize, store, record the attachment, and add the
 *     estimated cost to the caller's daily usage.
 *
 * @throws SpeechError for the expected failures above.
 */
export async function speakMessage(
  db: DbOrTx,
  tools: Pick<ToolServices, "speech" | "attachments">,
  actor: { id: string; familyId: string },
  messageId: string,
): Promise<SpokenMessage> {
  // Step 1: family-scoped lookup, then current membership.
  const [message] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.familyId, actor.familyId)))
    .limit(1);
  if (!message) throw new SpeechError("not_found", "Message not found.");
  try {
    await requireMembership(db, actor, message.conversationId);
  } catch (error) {
    if (error instanceof ChatError) throw new SpeechError("not_found", "Message not found.");
    throw error;
  }
  if (message.status !== "visible" || message.senderKind !== "agent" || !message.body) {
    throw new SpeechError("not_found", "Message not found.");
  }

  // Step 2: the merged permission for everyone currently in the conversation.
  const policy = await effectivePolicyForConversation(db, {
    familyId: actor.familyId,
    conversationId: message.conversationId,
    triggeringUserId: actor.id,
  });
  if (!policy.tools.tts) throw new SpeechError("forbidden", "Reading messages aloud is turned off here.");

  const { speech, attachments: store } = tools;
  if (!speech || !store) throw new SpeechError("unavailable", "Reading aloud isn't set up on this server.");

  // Step 3: cached?
  const [cached] = await db
    .select()
    .from(attachments)
    .where(
      and(
        eq(attachments.familyId, actor.familyId),
        eq(attachments.messageId, message.id),
        eq(attachments.kind, "audio"),
        eq(attachments.moderationStatus, "allow"),
      ),
    )
    .orderBy(asc(attachments.id))
    .limit(1);
  if (cached) {
    const data = await store.get(cached.storageKey);
    if (data) return { data, mime: cached.mime };
  }

  // Step 4: synthesize once, even if several requests arrive together.
  const running = inFlight.get(message.id);
  if (running) return running;
  const body = message.body;
  const job = (async () => {
    const text = speakableText(body, await familyHandleMap(db, actor.familyId));
    let spoken;
    try {
      spoken = await speech.synthesize(text);
    } catch (error) {
      console.warn("[speech] synthesis failed", error instanceof Error ? error.message : error);
      throw new SpeechError("unavailable", "Couldn't read this message aloud right now.");
    }
    const storageKey = await store.put(actor.familyId, spoken.data, spoken.mime);
    try {
      await recordAttachment(db, {
        familyId: actor.familyId,
        messageId: message.id,
        kind: "audio",
        storageKey,
        mime: spoken.mime,
        bytes: spoken.data.byteLength,
        // Not a separate verdict: see the module comment. `allow` because
        // the spoken text is the visible, already-moderated message.
        moderationStatus: "allow",
      });
    } catch (error) {
      await store.remove(storageKey).catch(() => undefined);
      throw error;
    }
    // Usage accounting: TTS cost counts toward the caller's day like any
    // other AI spend (it is not a turn and uses no tokens).
    const [family] = await db.select({ timezone: families.timezone }).from(families).where(eq(families.id, actor.familyId));
    if (family) {
      await recordUsage(db, {
        userId: actor.id,
        familyId: actor.familyId,
        localDate: localDateFor(family.timezone, new Date()),
        turns: 0,
        tokens: 0,
        costMicros: spoken.costMicros,
      });
    }
    return { data: spoken.data, mime: spoken.mime };
  })();
  inFlight.set(message.id, job);
  try {
    return await job;
  } finally {
    inFlight.delete(message.id);
  }
}
