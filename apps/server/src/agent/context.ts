/**
 * Gathers what the agent may know for one turn: recent messages, the rolling
 * summary and family facts, all filtered by the **visibility rule**
 * (PLAN.md §2.4, §5):
 *
 *   A message or fact may enter the agent's context in a conversation only if
 *   `audience @> current_member_ids`, i.e. everyone present now was in its
 *   original audience.
 *
 * This keeps a group's newcomer from learning, through the agent, what was
 * said before they joined, and keeps facts that parents shared with only some
 * members out of conversations where others are present. Every query here
 * is scoped by `family_id` as well as by conversation.
 *
 * Reply threads (PLAN.md §11) change which messages a turn reads, never the
 * visibility rule:
 * - A main-timeline turn reads top-level messages only; replies stay in
 *   their threads.
 * - A thread turn reads the main timeline up to the thread's root, then the
 *   root and its replies up to the trigger. Main-timeline messages posted
 *   after the root belong to other topics and are left out.
 */
import { and, arrayContains, desc, eq, gt, inArray, isNull, lt, lte, not, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { agents, conversationSummaries, familyFacts, messages, users } from "../db/schema/index.ts";

/**
 * How many recent messages are sent to the model verbatim. Older ones reach
 * it only through the rolling summary. 30 is enough for a chat's working
 * memory while keeping each turn cheap.
 */
export const CONTEXT_MESSAGE_LIMIT = 30;

/** One prior message, ready to become a model message. */
export type ContextMessage = {
  /** `user` for family members, `assistant` for the agent's own earlier replies. */
  role: "user" | "assistant";
  /** Message text with mention tokens rendered as @handles; group messages from members are prefixed with the sender. */
  content: string;
  /** Message id (UUIDv7, so ids sort chronologically). */
  id: string;
};

/** Everything the agent may know about the conversation for one turn. */
export type TurnContext = {
  /**
   * Rolling summary of older top-level messages, or null if none exists or it
   * fails the visibility rule. For a thread turn, only a summary that ends at
   * or before the thread's root is used.
   */
  summary: string | null;
  /**
   * Recent visible messages, oldest first, ending with the newest at or before
   * `upToMessageId`. Main-timeline turn: top-level messages only. Thread turn:
   * top-level messages before the root, then the root, then its replies.
   */
  messages: ContextMessage[];
  /** Contents of family facts visible to everyone present. */
  facts: string[];
};

/** Input for {@link buildTurnContext}. */
export type BuildContextInput = {
  /** Family that owns the conversation; every query is scoped by it. */
  familyId: string;
  /** The conversation the agent is replying in. */
  conversationId: string;
  /** Ids of the humans currently in the conversation. Must not be empty. */
  memberIds: string[];
  /** Newest message to include (normally the trigger message), so replies never see later messages. */
  upToMessageId: string;
  /** Whether to prefix member messages with their name (groups) or not (agent DMs). */
  prefixSenders: boolean;
  /**
   * Root of the reply thread the agent is answering in (the trigger's
   * `parentMessageId`), or null / omitted for a main-timeline turn. Threads
   * are one level deep, so this is always a top-level message.
   */
  threadRootId?: string | null;
};

/**
 * Builds the turn context under the visibility rule.
 *
 * @throws Error if `memberIds` is empty. An empty audience would make the
 *   containment check trivially true and expose every message.
 */
export async function buildTurnContext(db: DbOrTx, input: BuildContextInput): Promise<TurnContext> {
  // Guard: `audience @> '{}'` is true for every row, so an empty member list
  // would disable the visibility rule entirely. Refuse rather than leak.
  if (input.memberIds.length === 0) {
    throw new Error("buildTurnContext needs at least one current member.");
  }

  const threadRootId = input.threadRootId ?? null;
  // Where the main timeline stops for this turn: at the trigger for a
  // main-timeline turn, at the thread's root for a thread turn.
  const timelineEnd = threadRootId ?? input.upToMessageId;
  const summary = await usableSummary(db, input, timelineEnd);
  const recent = threadRootId
    ? await threadTurnMessages(db, input, threadRootId, summary?.upToMessageId ?? null)
    : await timelineMessages(db, input, {
        afterMessageId: summary?.upToMessageId ?? null,
        upTo: lte(messages.id, input.upToMessageId),
        limit: CONTEXT_MESSAGE_LIMIT,
      });
  const facts = await visibleFacts(db, input.familyId, input.memberIds);
  const handles = await familyHandleMap(db, input.familyId);

  return {
    summary: summary?.text ?? null,
    messages: recent.map((row) => ({
      id: row.id,
      role: row.senderKind === "agent" ? "assistant" : "user",
      content: formatMessage(row, handles, input.prefixSenders),
    })),
    facts,
  };
}

/** The `<@uuid>` mention token format stored in message bodies (PLAN.md §5). */
const MENTION_TOKEN = /<@([0-9a-f-]{36})>/gi;

/** Replaces `<@uuid>` tokens with `@handle`; unknown ids become "@someone". */
export function renderMentions(body: string, handles: ReadonlyMap<string, string>): string {
  return body.replace(MENTION_TOKEN, (_token, id: string) => `@${handles.get(id.toLowerCase()) ?? "someone"}`);
}

/** Row shape read for context messages. */
type MessageRow = {
  id: string;
  senderKind: "user" | "agent" | "system";
  body: string;
  senderName: string | null;
  senderHandle: string | null;
};

/** Formats one message for the model. */
function formatMessage(row: MessageRow, handles: ReadonlyMap<string, string>, prefixSenders: boolean): string {
  const text = renderMentions(row.body, handles);
  if (row.senderKind !== "user" || !prefixSenders) return text;
  return `[${row.senderName ?? "Someone"} (@${row.senderHandle ?? "unknown"})]: ${text}`;
}

/**
 * Returns the newest summary ending at or before `timelineEnd` if every
 * message it covers passes the visibility rule for the current members;
 * otherwise null.
 *
 * A summary has no audience of its own, so it inherits the strictest one: if
 * any visible message it covers had an audience missing someone now present
 * (e.g. a member joined the group later), the whole summary is withheld and
 * the agent works from recent messages alone. That can lose some context,
 * but it can never leak.
 *
 * @param timelineEnd Last main-timeline message the turn may know about: the
 *   trigger, or the thread's root for a thread turn (so a thread turn never
 *   learns, through the summary, what the main timeline said after the root).
 */
async function usableSummary(
  db: DbOrTx,
  input: BuildContextInput,
  timelineEnd: string,
): Promise<{ text: string; upToMessageId: string } | null> {
  const [latest] = await db
    .select({ summary: conversationSummaries.summary, upToMessageId: conversationSummaries.upToMessageId })
    .from(conversationSummaries)
    .where(
      and(
        eq(conversationSummaries.familyId, input.familyId),
        eq(conversationSummaries.conversationId, input.conversationId),
        // Never use a summary that covers messages after the trigger (or, in
        // a thread, after the root).
        lte(conversationSummaries.upToMessageId, timelineEnd),
      ),
    )
    .orderBy(desc(conversationSummaries.upToMessageId))
    .limit(1);
  if (!latest) return null;

  const [hidden] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.familyId, input.familyId),
        eq(messages.conversationId, input.conversationId),
        lte(messages.id, latest.upToMessageId),
        eq(messages.status, "visible"),
        // Thread replies are deliberately checked too, although summaries now
        // cover top-level messages only: summaries written before that change
        // may have folded replies in, and checking more can only withhold.
        not(arrayContains(messages.audience, input.memberIds)),
      ),
    )
    .limit(1);
  if (hidden) return null;

  return { text: latest.summary, upToMessageId: latest.upToMessageId };
}

/**
 * The newest messages matching `scope` that may enter the context, oldest
 * first. This is the one place context messages are read, so every message
 * the model sees passes the same checks: same family and conversation,
 * `visible` (pending, blocked and deleted messages never reach the model),
 * from a member or the agent, and the visibility rule.
 *
 * @param scope Extra conditions choosing which part of the conversation to read.
 * @param limit Most messages to return (the newest ones win).
 */
async function selectContextMessages(
  db: DbOrTx,
  input: BuildContextInput,
  scope: SQL[],
  limit: number,
): Promise<MessageRow[]> {
  if (limit <= 0) return [];
  const rows = await db
    .select({
      id: messages.id,
      senderKind: messages.senderKind,
      body: messages.body,
      senderName: users.displayName,
      senderHandle: users.handle,
    })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.senderUserId))
    .where(
      and(
        eq(messages.familyId, input.familyId),
        eq(messages.conversationId, input.conversationId),
        eq(messages.status, "visible"),
        // System notices ("it's bedtime") are for people, not the model.
        inArray(messages.senderKind, ["user", "agent"]),
        // The visibility rule.
        arrayContains(messages.audience, input.memberIds),
        ...scope,
      ),
    )
    .orderBy(desc(messages.id))
    .limit(limit);
  return rows.reverse();
}

/**
 * Newest top-level messages after the summary (if any) and within `upTo`,
 * oldest first. Thread replies are left out: they belong to their thread.
 */
async function timelineMessages(
  db: DbOrTx,
  input: BuildContextInput,
  options: { afterMessageId: string | null; upTo: SQL; limit: number },
): Promise<MessageRow[]> {
  return selectContextMessages(
    db,
    input,
    [
      isNull(messages.parentMessageId),
      options.upTo,
      options.afterMessageId ? gt(messages.id, options.afterMessageId) : sql`true`,
    ],
    options.limit,
  );
}

/**
 * Messages for a thread turn, oldest first: top-level messages before the
 * root (after the summary), then the root, then its replies up to the trigger.
 *
 * The thread comes first in the {@link CONTEXT_MESSAGE_LIMIT} budget, because
 * it is what the member is asking about; the root is always kept (it states
 * the topic), then the newest replies, and any room left goes to the main
 * timeline before the root. The root and every reply still pass the
 * visibility rule on their own: a member who joined after the root was
 * posted can reply in its thread, but the agent then works without the root.
 */
async function threadTurnMessages(
  db: DbOrTx,
  input: BuildContextInput,
  rootId: string,
  summaryEnd: string | null,
): Promise<MessageRow[]> {
  const root = await selectContextMessages(db, input, [eq(messages.id, rootId), isNull(messages.parentMessageId)], 1);
  const replies = await selectContextMessages(
    db,
    input,
    [eq(messages.parentMessageId, rootId), lte(messages.id, input.upToMessageId)],
    CONTEXT_MESSAGE_LIMIT - root.length,
  );
  // Strictly before the root: the root itself is already in `root` (or was
  // withheld by the visibility rule, and must stay out).
  const before = await timelineMessages(db, input, {
    afterMessageId: summaryEnd,
    upTo: lt(messages.id, rootId),
    limit: CONTEXT_MESSAGE_LIMIT - root.length - replies.length,
  });
  return [...before, ...root, ...replies];
}

/** Family facts whose audience includes everyone present (the visibility rule). */
async function visibleFacts(db: DbOrTx, familyId: string, memberIds: string[]): Promise<string[]> {
  const rows = await db
    .select({ content: familyFacts.content })
    .from(familyFacts)
    .where(and(eq(familyFacts.familyId, familyId), arrayContains(familyFacts.audience, memberIds)))
    .orderBy(familyFacts.category, familyFacts.id);
  return rows.map((row) => row.content);
}

/** Map from user/agent id (lowercase) to @handle, for rendering mention tokens. */
export async function familyHandleMap(db: DbOrTx, familyId: string): Promise<Map<string, string>> {
  const people = await db.select({ id: users.id, handle: users.handle }).from(users).where(eq(users.familyId, familyId));
  const bots = await db.select({ id: agents.id, handle: agents.handle }).from(agents).where(eq(agents.familyId, familyId));
  return new Map([...people, ...bots].map((row) => [row.id.toLowerCase(), row.handle]));
}
