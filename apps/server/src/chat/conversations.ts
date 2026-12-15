/**
 * Conversations and membership: listing, the per-member agent DM, groups,
 * adding and removing members, muting.
 *
 * Access rule, applied by every function here: a member can see or act on a
 * conversation only if it belongs to their family AND they are a CURRENT
 * member (`left_at IS NULL`). Anything else is reported as `not_found`, so
 * nobody can probe for conversations they are not in. The family id always
 * comes from the signed-in member, never from client input.
 */
import type { AgentMode, ConversationSummary } from "@family-ai/shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database, DbOrTx } from "../db/client.ts";
import { conversationMembers, conversations, messages, users } from "../db/schema/index.ts";
import { ChatError, notFound } from "./errors.ts";
import { loadMentions } from "./mentions.ts";
import { toChatMessage } from "./serialize.ts";
import { unreadRepliesByConversation } from "./threads.ts";
import type { ChatServices } from "./services.ts";
import type { Actor, ConversationRow, MembershipRow } from "./types.ts";

// ---------------------------------------------------------------------------
// Access checks
// ---------------------------------------------------------------------------

/**
 * Loads a conversation the actor may access: same family, current member,
 * not archived.
 *
 * @param lock When true (inside a transaction), locks the conversation row
 *   so membership changes and posts in this conversation are serialized and
 *   a message's `audience` always matches the membership it was posted under.
 * @throws ChatError `not_found` in every other case (wrong family, never a
 *   member, left, archived, or no such id), deliberately indistinguishable.
 */
export async function requireMembership(
  db: DbOrTx,
  actor: Pick<Actor, "id" | "familyId">,
  conversationId: string,
  lock = false,
): Promise<{ conversation: ConversationRow; membership: MembershipRow }> {
  const query = db
    .select({ conversation: conversations, membership: conversationMembers })
    .from(conversations)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, conversations.id),
        eq(conversationMembers.userId, actor.id),
      ),
    )
    .where(
      and(
        eq(conversations.id, conversationId),
        // Family scoping: a member can never reach another family's rows,
        // even with a valid conversation id.
        eq(conversations.familyId, actor.familyId),
        // Current members only: people who left lose access to everything.
        isNull(conversationMembers.leftAt),
        isNull(conversations.archivedAt),
      ),
    )
    .limit(1);
  const [row] = lock ? await query.for("update", { of: conversations }) : await query;
  if (!row) throw notFound();
  return row;
}

/**
 * Ids of a conversation's current human members (`left_at IS NULL`). This is
 * exactly the `audience` stamped on a message posted now.
 */
export async function currentMemberIds(db: DbOrTx, conversationId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), isNull(conversationMembers.leftAt)));
  return rows.map((r) => r.userId);
}

/**
 * Checks that every id is an active member of the actor's family.
 *
 * @throws ChatError `invalid_request` if any id is unknown, suspended, or in another family.
 */
async function assertActiveFamilyMembers(db: DbOrTx, familyId: string, userIds: readonly string[]) {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return;
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.familyId, familyId), inArray(users.id, unique), eq(users.status, "active")));
  if (rows.length !== unique.length) {
    throw new ChatError("invalid_request", "Only active members of your family can be added.");
  }
}

// ---------------------------------------------------------------------------
// Agent DM
// ---------------------------------------------------------------------------

/**
 * Returns the member's private conversation with the agent, creating it on
 * first use.
 *
 * Race-safe: two devices calling this at once cannot create two DMs. The
 * insert uses `ON CONFLICT DO NOTHING` against the partial unique index
 * `conversations_agent_dm_owner_idx` (one `agent_dm` per `created_by`); the
 * loser of the race reads the winner's row instead. The conversation and its
 * single membership row are inserted in one transaction, so a DM never
 * exists without its owner as member.
 */
export async function ensureAgentDm(db: Database, actor: Pick<Actor, "id" | "familyId">): Promise<ConversationRow> {
  const existing = await findAgentDm(db, actor);
  if (existing) return existing;

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(conversations)
      .values({ familyId: actor.familyId, kind: "agent_dm", title: null, agentMode: "always", createdBy: actor.id })
      .onConflictDoNothing({ target: conversations.createdBy, where: sql`${conversations.kind} = 'agent_dm'` })
      .returning();
    if (!created) {
      // Another request won the race and has committed (the unique index
      // waited for it), so its row is visible now.
      const winner = await findAgentDm(tx, actor);
      if (!winner) throw new Error("Agent DM vanished after a unique conflict.");
      return winner;
    }
    await tx.insert(conversationMembers).values({
      conversationId: created.id,
      userId: actor.id,
      familyId: actor.familyId,
    });
    return created;
  });
}

/** Finds the actor's agent DM, if it exists. */
async function findAgentDm(db: DbOrTx, actor: Pick<Actor, "id" | "familyId">) {
  const [row] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.familyId, actor.familyId),
        eq(conversations.kind, "agent_dm"),
        eq(conversations.createdBy, actor.id),
      ),
    )
    .limit(1);
  return row;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

/**
 * Lists the actor's current conversations with unread counts and a preview,
 * agent DM first, then by latest activity. Creates the agent DM if missing.
 */
export async function listConversations(db: Database, actor: Actor): Promise<ConversationSummary[]> {
  await ensureAgentDm(db, actor);

  const rows = await db
    .select({ conversation: conversations, membership: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(
      and(
        eq(conversationMembers.userId, actor.id),
        eq(conversationMembers.familyId, actor.familyId),
        eq(conversations.familyId, actor.familyId),
        isNull(conversationMembers.leftAt),
        isNull(conversations.archivedAt),
      ),
    );

  const summaries = await summarize(db, actor, rows);
  return summaries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "agent_dm" ? -1 : 1;
    return b.lastMessageAt.localeCompare(a.lastMessageAt);
  });
}

/**
 * One conversation's summary for the actor.
 *
 * @throws ChatError `not_found` unless the actor is a current member.
 */
export async function getConversationSummary(
  db: Database,
  actor: Actor,
  conversationId: string,
): Promise<ConversationSummary> {
  const row = await requireMembership(db, actor, conversationId);
  const [summary] = await summarize(db, actor, [row]);
  return summary!;
}

/**
 * Builds summaries for conversations the actor is known to be a current
 * member of (callers have already applied the access rule).
 */
async function summarize(
  db: Database,
  actor: Actor,
  rows: Array<{ conversation: ConversationRow; membership: MembershipRow }>,
): Promise<ConversationSummary[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.conversation.id);

  // Current members of each conversation.
  const memberRows = await db
    .select({ conversationId: conversationMembers.conversationId, userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(inArray(conversationMembers.conversationId, ids), isNull(conversationMembers.leftAt)));

  // Unread = visible main-timeline messages from others, newer than the read
  // marker, and sent since the actor (last) joined, so joining an old group
  // does not flood them with "unread" history. UUIDv7 ids compare in time
  // order. Thread replies don't count: the read marker only ever points at
  // main-timeline messages, and replies interleave with them in time.
  const unreadRows = await db
    .select({ conversationId: messages.conversationId, count: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, messages.conversationId),
        eq(conversationMembers.userId, actor.id),
      ),
    )
    .where(
      and(
        inArray(messages.conversationId, ids),
        eq(messages.familyId, actor.familyId),
        eq(messages.status, "visible"),
        isNull(messages.parentMessageId),
        sql`${messages.senderUserId} IS DISTINCT FROM ${actor.id}`,
        sql`${messages.createdAt} >= ${conversationMembers.joinedAt}`,
        sql`(${conversationMembers.lastReadMessageId} IS NULL OR ${messages.id} > ${conversationMembers.lastReadMessageId})`,
      ),
    )
    .groupBy(messages.conversationId);

  // Newest main-timeline message per conversation, for the preview line.
  const lastRows = await db
    .selectDistinctOn([messages.conversationId])
    .from(messages)
    .where(
      and(
        inArray(messages.conversationId, ids),
        eq(messages.familyId, actor.familyId),
        isNull(messages.parentMessageId),
      ),
    )
    .orderBy(messages.conversationId, desc(messages.id));
  const lastMentions = await loadMentions(db, lastRows);

  // Plus unread replies in threads the actor follows and hasn't muted.
  const unreadReplies = await unreadRepliesByConversation(db, actor, ids);

  return rows.map(({ conversation, membership }) => {
    const last = lastRows.find((m) => m.conversationId === conversation.id);
    return {
      id: conversation.id,
      kind: conversation.kind,
      title: conversation.title,
      agentMode: conversation.agentMode,
      memberIds: memberRows.filter((m) => m.conversationId === conversation.id).map((m) => m.userId),
      createdBy: conversation.createdBy,
      lastMessageAt: (conversation.lastMessageAt ?? conversation.createdAt).toISOString(),
      lastMessage: last ? toChatMessage({ ...last, mentions: lastMentions.get(last.id) ?? [] }) : null,
      unreadCount:
        (unreadRows.find((u) => u.conversationId === conversation.id)?.count ?? 0) +
        (unreadReplies.get(conversation.id) ?? 0),
      muted: membership.muted,
    };
  });
}

// ---------------------------------------------------------------------------
// Groups and membership changes
// ---------------------------------------------------------------------------

/**
 * Creates a group with the actor as a member, plus `memberIds`.
 *
 * @throws ChatError `invalid_request` if any member is not an active member of the actor's family.
 */
export async function createGroup(
  chat: ChatServices,
  actor: Actor,
  input: { title: string; memberIds: string[]; agentMode: AgentMode },
): Promise<ConversationRow> {
  const memberIds = [...new Set([actor.id, ...input.memberIds])];
  const conversation = await chat.db.transaction(async (tx) => {
    // Family scoping: only people from the actor's own family can be added.
    await assertActiveFamilyMembers(tx, actor.familyId, memberIds);
    const [created] = await tx
      .insert(conversations)
      .values({
        familyId: actor.familyId,
        kind: "group",
        title: input.title,
        agentMode: input.agentMode,
        createdBy: actor.id,
      })
      .returning();
    if (!created) throw new Error("Conversation insert returned no row.");
    await tx
      .insert(conversationMembers)
      .values(memberIds.map((userId) => ({ conversationId: created.id, userId, familyId: actor.familyId })));
    return created;
  });
  await chat.realtime.publishToConversation(conversation.id, {
    type: "conversation.updated",
    conversationId: conversation.id,
  });
  return conversation;
}

/**
 * Renames a group or changes its agent mode. Any current member may do this.
 *
 * @throws ChatError `not_found` (not a member), `invalid_request` (agent DMs can't be changed).
 */
export async function updateConversation(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  input: { title?: string | undefined; agentMode?: AgentMode | undefined },
): Promise<void> {
  const { conversation } = await requireMembership(chat.db, actor, conversationId);
  if (conversation.kind !== "group") {
    throw new ChatError("invalid_request", "Only groups can be renamed or reconfigured.");
  }
  await chat.db
    .update(conversations)
    .set({
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.agentMode !== undefined ? { agentMode: input.agentMode } : {}),
    })
    .where(and(eq(conversations.id, conversation.id), eq(conversations.familyId, actor.familyId)));
  await chat.realtime.publishToConversation(conversation.id, { type: "conversation.updated", conversationId });
}

/**
 * Adds family members to a group. Any current member may add people.
 * Re-adding someone who left clears `left_at` and resets `joined_at`, so
 * their unread count starts fresh.
 *
 * Visibility note (PLAN.md §9.4): new members see earlier group messages,
 * but those messages' `audience` does not include them, so the agent will
 * not bring earlier content into its context while they are present.
 *
 * @throws ChatError `not_found`, or `invalid_request` for agent DMs or non-family/inactive users.
 */
export async function addMembers(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  userIds: string[],
): Promise<void> {
  await chat.db.transaction(async (tx) => {
    // Lock the conversation so a concurrent post stamps either the old or
    // the new audience, never a mix.
    const { conversation } = await requireMembership(tx, actor, conversationId, true);
    if (conversation.kind !== "group") {
      throw new ChatError("invalid_request", "Agent DMs are private to one member.");
    }
    await assertActiveFamilyMembers(tx, actor.familyId, userIds);
    await tx
      .insert(conversationMembers)
      .values([...new Set(userIds)].map((userId) => ({ conversationId, userId, familyId: actor.familyId })))
      .onConflictDoUpdate({
        target: [conversationMembers.conversationId, conversationMembers.userId],
        set: { leftAt: null, joinedAt: sql`now()` },
        // Only rejoin people who had left; current members keep their history.
        setWhere: sql`${conversationMembers.leftAt} IS NOT NULL`,
      });
  });
  await chat.realtime.publishToConversation(conversationId, { type: "conversation.updated", conversationId });
}

/**
 * Removes a member from a group (sets `left_at`; rows are never deleted, so
 * past audiences stay explainable). Members may always remove themselves
 * (leave); removing someone else is for parents only.
 *
 * @throws ChatError `not_found`, `forbidden` (non-parent removing someone
 *   else), or `invalid_request` (agent DMs; target not a current member).
 */
export async function removeMember(
  chat: ChatServices,
  actor: Actor,
  conversationId: string,
  userId: string,
): Promise<void> {
  await chat.db.transaction(async (tx) => {
    const { conversation } = await requireMembership(tx, actor, conversationId, true);
    if (conversation.kind !== "group") {
      throw new ChatError("invalid_request", "You can't leave your conversation with the agent.");
    }
    if (userId !== actor.id && actor.role !== "parent") {
      throw new ChatError("forbidden", "Only parents can remove other members.");
    }
    const removed = await tx
      .update(conversationMembers)
      .set({ leftAt: sql`now()` })
      .where(
        and(
          eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.userId, userId),
          eq(conversationMembers.familyId, actor.familyId),
          isNull(conversationMembers.leftAt),
        ),
      )
      .returning({ userId: conversationMembers.userId });
    if (removed.length === 0) throw new ChatError("invalid_request", "That person is not in this conversation.");
  });
  const event = { type: "conversation.updated", conversationId } as const;
  await chat.realtime.publishToConversation(conversationId, event);
  // The removed member is no longer "current", so tell them directly; their
  // client refetches, gets 404, and drops the conversation.
  chat.realtime.publishToUser(userId, event);
}

/** Mutes or unmutes push notifications for the actor in one conversation. */
export async function setMuted(db: Database, actor: Actor, conversationId: string, muted: boolean): Promise<void> {
  await requireMembership(db, actor, conversationId);
  await db
    .update(conversationMembers)
    .set({ muted })
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, actor.id)));
}
