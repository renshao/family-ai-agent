/**
 * Web push for new messages: decides who gets notified about a newly visible
 * message, sends to each of their devices, and cleans up dead subscriptions.
 *
 * Recipient rule, step by step (see {@link selectRecipients}):
 *   current, active members of the conversation
 *   − for a thread reply: anyone who doesn't follow the thread, or muted it
 *     (PLAN.md §11; followers are the root's author, repliers and members
 *     @mentioned in a reply)
 *   − the sender
 *   − members who muted the conversation
 *   − members looking at the conversation right now (open WebSocket)
 *   − members for whom `shouldNotify` says no (e.g. a child's quiet hours,
 *     PLAN.md §6.2, plugged in by the policy engine)
 *
 * Only `visible` messages are ever announced, so a notification can never
 * leak text that is pending moderation, blocked or hidden.
 */
import { renderMentions } from "@family-ai/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { conversationMembers, pushSubscriptions, threadFollowers, users } from "../db/schema/index.ts";
import { loadDirectory } from "../chat/directory.ts";
import type { ConversationRow, StoredMessage } from "../chat/types.ts";
import type { Realtime } from "../realtime/realtime.ts";
import { isGoneError, type PushSend } from "./web-push.ts";

/** Longest notification body, in characters, before it is cut with an ellipsis. */
export const PUSH_BODY_MAX_LENGTH = 140;

/**
 * Asked once per would-be recipient before pushing to them. Return false to
 * stay silent (the message is still delivered in the app). Defaults to always
 * true; the policy engine plugs a child's quiet hours in here (PLAN.md §6.2).
 * Throwing counts as false: when in doubt, don't wake a child up.
 */
export type ShouldNotify = (userId: string) => Promise<boolean>;

/** What happened to one notification, for logs and tests. */
export type PushDeliveryReport = {
  /** Members chosen to be notified. */
  recipients: string[];
  /** Devices the push service accepted. */
  delivered: number;
  /** Subscriptions deleted because the push service said they are gone. */
  removed: number;
  /** Other failed deliveries (logged, subscription kept). */
  failed: number;
};

/** Sends push notifications about new messages. */
export interface MessageNotifier {
  /** Whether push is configured (VAPID keys present). */
  readonly enabled: boolean;

  /**
   * Announces a message that just became visible, without blocking the
   * caller: errors are logged, never thrown. No-op for non-visible messages
   * or when push is disabled.
   */
  notifyVisibleMessage(message: StoredMessage, conversation: ConversationRow): void;

  /** Same as {@link notifyVisibleMessage} but awaitable, with a report. For tests and jobs. */
  deliver(message: StoredMessage, conversation: ConversationRow): Promise<PushDeliveryReport>;
}

/** Inputs for {@link createPushNotifier}. */
export type PushNotifierOptions = {
  /** Database for members, names and subscriptions. */
  db: Database;
  /** The push transport, or null to disable push entirely. */
  send: PushSend | null;
  /** Used to skip members who have the conversation open right now. */
  realtime: Realtime;
  /** Per-recipient veto; defaults to always notify. */
  shouldNotify?: ShouldNotify | undefined;
};

/** Builds the message notifier. */
export function createPushNotifier(options: PushNotifierOptions): MessageNotifier {
  const { db, send, realtime } = options;
  const shouldNotify = options.shouldNotify ?? (async () => true);
  const empty: PushDeliveryReport = { recipients: [], delivered: 0, removed: 0, failed: 0 };

  async function deliver(message: StoredMessage, conversation: ConversationRow): Promise<PushDeliveryReport> {
    if (!send || message.status !== "visible") return empty;

    const recipients = await selectRecipients(db, realtime, shouldNotify, message, conversation);
    if (recipients.length === 0) return empty;

    // Family-scoped: only subscriptions of these members in this family.
    const subscriptions = await db
      .select()
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.familyId, conversation.familyId),
          inArray(pushSubscriptions.userId, recipients),
        ),
      );
    if (subscriptions.length === 0) return { ...empty, recipients };

    const payload = JSON.stringify(await buildPayload(db, message, conversation));
    const report: PushDeliveryReport = { recipients, delivered: 0, removed: 0, failed: 0 };

    await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          await send({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, payload);
          report.delivered += 1;
          await db
            .update(pushSubscriptions)
            .set({ lastUsedAt: new Date() })
            .where(eq(pushSubscriptions.id, subscription.id));
        } catch (error) {
          if (isGoneError(error)) {
            // The device unsubscribed or the app was removed: forget it for good.
            report.removed += 1;
            await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscription.id));
          } else {
            report.failed += 1;
            console.warn(`Push delivery failed for subscription ${subscription.id}.`, error);
          }
        }
      }),
    );
    return report;
  }

  return {
    enabled: send !== null,
    deliver,
    notifyVisibleMessage(message, conversation) {
      if (!send || message.status !== "visible") return;
      deliver(message, conversation).catch((error: unknown) => {
        console.error(`Push notification for message ${message.id} failed.`, error);
      });
    },
  };
}

/**
 * Chooses who to notify about `message` (see the module comment for the rule).
 */
async function selectRecipients(
  db: Database,
  realtime: Realtime,
  shouldNotify: ShouldNotify,
  message: StoredMessage,
  conversation: ConversationRow,
): Promise<string[]> {
  // Current, active members who have not muted the conversation.
  const members = and(
    eq(conversationMembers.conversationId, conversation.id),
    eq(conversationMembers.familyId, conversation.familyId),
    isNull(conversationMembers.leftAt),
    eq(conversationMembers.muted, false),
    eq(users.status, "active"),
  );
  const rows = message.parentMessageId
    ? // A thread reply: of those, only the thread's unmuted followers.
      await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .innerJoin(users, eq(users.id, conversationMembers.userId))
        .innerJoin(
          threadFollowers,
          and(
            eq(threadFollowers.rootMessageId, message.parentMessageId),
            eq(threadFollowers.userId, conversationMembers.userId),
            eq(threadFollowers.familyId, conversation.familyId),
            eq(threadFollowers.muted, false),
          ),
        )
        .where(members)
    : await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .innerJoin(users, eq(users.id, conversationMembers.userId))
        .where(members);

  const recipients: string[] = [];
  for (const { userId } of rows) {
    // Never notify people about their own message.
    if (userId === message.senderUserId) continue;
    // They are looking at it right now; the app already shows the message.
    if (realtime.isViewing(userId, conversation.id)) continue;
    // Policy veto (quiet hours). Fail closed: an error means stay silent.
    const allowed = await shouldNotify(userId).catch((error: unknown) => {
      console.warn(`shouldNotify failed for ${userId}; not notifying.`, error);
      return false;
    });
    if (allowed) recipients.push(userId);
  }
  return recipients;
}

/** Builds the notification title, text and tap target. */
async function buildPayload(db: Database, message: StoredMessage, conversation: ConversationRow) {
  const directory = await loadDirectory(db, conversation.familyId);
  const senderName = senderDisplayName(message, directory);
  const isReply = message.parentMessageId !== null;
  const who = isReply ? `${senderName} replied` : senderName;
  const title = conversation.kind === "group" && conversation.title ? `${who} in ${conversation.title}` : who;
  return {
    title,
    body: truncate(renderMentions(message.body, directory), PUSH_BODY_MAX_LENGTH),
    // A reply opens its thread; the web app reads `?thread=` once it has a thread screen.
    url: isReply ? `/c/${conversation.id}?thread=${message.parentMessageId}` : `/c/${conversation.id}`,
    conversationId: conversation.id,
  };
}

/** Name to show for the sender: the member, the agent, or the app for system notices. */
function senderDisplayName(
  message: StoredMessage,
  directory: Awaited<ReturnType<typeof loadDirectory>>,
): string {
  if (message.senderKind === "user") {
    return directory.find((e) => e.kind === "user" && e.id === message.senderUserId)?.displayName ?? "Someone";
  }
  if (message.senderKind === "agent") {
    return directory.find((e) => e.kind === "agent")?.displayName ?? "Assistant";
  }
  return "Family AI";
}

/** Cuts `text` to at most `max` characters, ending with an ellipsis when cut. */
function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
