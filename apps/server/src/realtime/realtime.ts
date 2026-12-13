/**
 * The `Realtime` seam: how server code (chat routes now, the agent loop in
 * build step 2) pushes events to members' open WebSockets.
 *
 * Recipient rule: conversation events go only to the conversation's CURRENT
 * members (`left_at IS NULL`) whose accounts are active. Someone who left or
 * was removed stops receiving events at once, even with a socket still open.
 */
import type { RealtimeEvent } from "@family-ai/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { conversationMembers, users } from "../db/schema/index.ts";
import type { RealtimeHub } from "./hub.ts";

/**
 * Publishes realtime events. Every method is best effort: a member who is
 * offline simply misses the event and catches up by refetching when their
 * socket reconnects. Never use realtime delivery as the only record of
 * anything; persist first, then publish.
 */
export interface Realtime {
  /**
   * Sends an event to all open sockets of one member, e.g. their own read
   * marker moving, or a `conversation.updated` after they were removed.
   */
  publishToUser(userId: string, event: RealtimeEvent): void;

  /** Sends an event to all open sockets of each listed member. */
  publishToUsers(userIds: Iterable<string>, event: RealtimeEvent): void;

  /**
   * Sends an event to every current, active member of a conversation.
   * Use for `message.created`, `message.updated`, `message.delta`,
   * `agent.typing`, `conversation.updated` and `read`.
   *
   * The caller must have already decided the event is safe for everyone in
   * the room: e.g. only publish `message.delta` when the room's merged policy
   * allows streaming, because deltas bypass the "body only when visible" rule.
   *
   * @param conversationId Conversation whose members receive the event. Must
   *   be an id the caller obtained from a family-scoped lookup.
   */
  publishToConversation(conversationId: string, event: RealtimeEvent): Promise<void>;

  /**
   * Whether the member has this conversation open in the foreground on any
   * device right now. Used to skip push notifications they would not need.
   */
  isViewing(userId: string, conversationId: string): boolean;
}

/**
 * Builds the {@link Realtime} implementation over a connection hub.
 *
 * @param db Used to look up a conversation's current members at publish time.
 * @param hub Open sockets. Tests can pass a hub with fake sockets, or an empty one.
 */
export function createRealtime(db: Database, hub: RealtimeHub): Realtime {
  return {
    publishToUser: (userId, event) => hub.publishToUser(userId, event),
    publishToUsers: (userIds, event) => hub.publishToUsers(userIds, event),
    isViewing: (userId, conversationId) => hub.isViewing(userId, conversationId),

    async publishToConversation(conversationId, event) {
      // Skip the query when nobody is connected (common in tests and at night).
      if (hub.connectionCount() === 0) return;
      // Visibility: current members only (left_at IS NULL), active accounts only.
      const rows = await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .innerJoin(users, eq(users.id, conversationMembers.userId))
        .where(
          and(
            eq(conversationMembers.conversationId, conversationId),
            isNull(conversationMembers.leftAt),
            eq(users.status, "active"),
          ),
        );
      hub.publishToUsers(
        rows.map((r) => r.userId),
        event,
      );
    },
  };
}
