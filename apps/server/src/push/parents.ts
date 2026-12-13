/**
 * Web push to a family's parents, for parent-facing notices: new approval
 * requests and weekly summaries. (Safety alerts have their own notifier in
 * `agent/parent-alerts.ts`, which must throw when nothing was delivered.)
 *
 * Family scoping: parents and their devices are looked up in `familyId`
 * only. Quiet hours don't apply (parents have none by default), and
 * subscriptions the push service reports as gone are deleted.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { pushSubscriptions, users } from "../db/schema/index.ts";
import { isGoneError, type PushSend } from "./web-push.ts";

/** A notification for parents, in the JSON shape the service worker reads. */
export type ParentNotice = {
  /** Notification title. */
  title: string;
  /** Notification text. Never message content: summaries and counts only. */
  body: string;
  /** App path opened on tap, e.g. "/parents/approvals". */
  url: string;
};

/**
 * Sends `notice` to every device of every active parent in the family.
 *
 * @param send The push transport, or null when push is off (no-op, returns 0).
 * @param options.exceptUserId A parent not to notify (e.g. the one who caused it).
 * @returns How many devices accepted the notification. Never throws for
 *   delivery failures (they are logged); database errors propagate.
 */
export async function pushToParents(
  db: Database,
  send: PushSend | null,
  familyId: string,
  notice: ParentNotice,
  options: { exceptUserId?: string | null } = {},
): Promise<number> {
  if (!send) return 0;
  const parents = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.familyId, familyId),
        eq(users.role, "parent"),
        eq(users.status, "active"),
        ...(options.exceptUserId ? [ne(users.id, options.exceptUserId)] : []),
      ),
    );
  if (parents.length === 0) return 0;

  const devices = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.familyId, familyId),
        inArray(
          pushSubscriptions.userId,
          parents.map((parent) => parent.id),
        ),
      ),
    );

  // `conversationId: null`: not about one conversation (the worker then uses no notification tag).
  const payload = JSON.stringify({ ...notice, conversationId: null });
  let delivered = 0;
  await Promise.all(
    devices.map(async (device) => {
      try {
        await send({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload);
        delivered += 1;
      } catch (error) {
        if (isGoneError(error)) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
        else console.warn(`[push] parent notice to subscription ${device.id} failed`, error);
      }
    }),
  );
  return delivered;
}
