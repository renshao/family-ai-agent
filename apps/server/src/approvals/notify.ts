/**
 * Telling people about approval requests:
 * - New request → web push to every active parent of the family (not the
 *   requester), linking to the parents' approvals inbox.
 * - Decision → a system message in the requester's private agent chat, e.g.
 *   "Mom said yes: 30 more minutes tonight." A message (rather than only a
 *   realtime event) is persisted, so a child who was offline still finds the
 *   answer, and it reuses the normal message push (which respects the
 *   child's quiet hours and mute settings).
 *
 * Both are best effort: they run after the request or decision is committed
 * and never undo it. Payloads never include a child's free-text reason in the
 * push itself beyond the request summary; the reason is shown in the app.
 */
import { describeApprovalRequest } from "@family-ai/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import { ensureAgentDm } from "../chat/conversations.ts";
import { postMessage } from "../chat/messages.ts";
import type { ChatServices } from "../chat/services.ts";
import type { Database } from "../db/client.ts";
import { pushSubscriptions, users } from "../db/schema/index.ts";
import { isGoneError, type PushSend } from "../push/web-push.ts";
import type { ApprovalRow } from "./handlers.ts";

/** Where the new-request push takes a parent. */
export const APPROVALS_INBOX_URL = "/parents/approvals";

/**
 * Pushes "X is asking for …" to every active parent in the approval's family.
 *
 * @param send Web-push transport, or null when push is off (then this is a no-op).
 * @returns How many devices accepted the notification.
 */
export async function notifyParentsOfRequest(db: Database, send: PushSend | null, approval: ApprovalRow): Promise<number> {
  if (!send) return 0;

  // Family-scoped lookups: the requester and parents in the approval's family only.
  const [requester] = approval.requestedBy
    ? await db
        .select({ displayName: users.displayName })
        .from(users)
        .where(and(eq(users.id, approval.requestedBy), eq(users.familyId, approval.familyId)))
        .limit(1)
    : [];
  const parents = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.familyId, approval.familyId),
        eq(users.role, "parent"),
        eq(users.status, "active"),
        ...(approval.requestedBy ? [ne(users.id, approval.requestedBy)] : []),
      ),
    );
  if (parents.length === 0) return 0;

  const devices = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.familyId, approval.familyId),
        inArray(
          pushSubscriptions.userId,
          parents.map((parent) => parent.id),
        ),
      ),
    );

  const payload = JSON.stringify({
    title: `${requester?.displayName ?? "Someone"} is asking`,
    body: `${capitalize(describeApprovalRequest(approval.kind, approval.payload))}. Tap to decide.`,
    url: APPROVALS_INBOX_URL,
    conversationId: null,
  });

  let delivered = 0;
  await Promise.all(
    devices.map(async (device) => {
      try {
        await send({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload);
        delivered += 1;
      } catch (error) {
        if (isGoneError(error)) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
        else console.warn(`[approvals] push to subscription ${device.id} failed`, error);
      }
    }),
  );
  return delivered;
}

/**
 * Posts the decision as a system message in the requester's agent DM
 * (creating the DM if needed). The text names the deciding parent and what
 * was asked for, never anything else.
 *
 * @returns The posted message id, or null if the requester is gone.
 */
export async function notifyRequesterOfDecision(chat: ChatServices, approval: ApprovalRow): Promise<string | null> {
  if (!approval.requestedBy || approval.status === "pending") return null;
  const [requester] = await chat.db
    .select({ id: users.id, familyId: users.familyId })
    .from(users)
    .where(and(eq(users.id, approval.requestedBy), eq(users.familyId, approval.familyId)))
    .limit(1);
  if (!requester) return null;
  const [decider] = approval.decidedBy
    ? await chat.db
        .select({ displayName: users.displayName })
        .from(users)
        .where(and(eq(users.id, approval.decidedBy), eq(users.familyId, approval.familyId)))
        .limit(1)
    : [];

  const who = decider?.displayName ?? "A parent";
  const what = describeApprovalRequest(approval.kind, approval.payload);
  const body =
    approval.status === "approved" ? `${who} said yes: ${what}.` : `${who} said no to ${what}. Maybe another time!`;

  const dm = await ensureAgentDm(chat.db, requester);
  const message = await postMessage(chat, {
    familyId: approval.familyId,
    conversationId: dm.id,
    senderKind: "system",
    body,
  });
  return message.id;
}

/** "abc" → "Abc". */
function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
