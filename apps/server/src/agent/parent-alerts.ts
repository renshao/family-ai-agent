/**
 * Delivers moderation alerts to a child's parents by web push (PLAN.md §6.4
 * hard floor 2: distress is always escalated for teens and kids).
 *
 * The alert names the child and a short, non-graphic reason, never the
 * content itself; parents open the dashboard for details. If no parent
 * device can be reached, `notifyParents` throws, so the moderation event's
 * `parent_notified_at` stays null and the dashboard can show it as undelivered.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { pushSubscriptions, users } from "../db/schema/index.ts";
import type { ParentNotifier } from "../moderation/index.ts";
import type { PushSend } from "../push/web-push.ts";

/** Where the alert notification takes the parent: the dashboard's flagged items (build step 8). */
export const PARENT_ALERT_URL = "/parents";

/**
 * Builds a notifier that pushes alerts to every active parent in the family.
 *
 * @param send The web-push transport, or null when push is not configured
 *   (every alert then throws, and stays visible as undelivered).
 */
export function createPushParentNotifier(db: Database, send: PushSend | null): ParentNotifier {
  return {
    async notifyParents(alert) {
      if (!send) throw new Error("Push is not configured, so parents can't be alerted on their devices.");

      // Family-scoped: the child and their parents are looked up in the alert's family only.
      const [child] = await db
        .select({ displayName: users.displayName })
        .from(users)
        .where(and(eq(users.id, alert.subjectUserId), eq(users.familyId, alert.familyId)))
        .limit(1);
      const parents = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.familyId, alert.familyId), eq(users.role, "parent"), eq(users.status, "active")));
      if (parents.length === 0) throw new Error("The family has no active parent to alert.");

      const devices = await db
        .select()
        .from(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.familyId, alert.familyId),
            inArray(
              pushSubscriptions.userId,
              parents.map((parent) => parent.id),
            ),
          ),
        );

      const payload = JSON.stringify({
        title: alert.isDistress ? `Check in with ${child?.displayName ?? "your child"}` : "Family AI safety alert",
        body: `${child?.displayName ?? "Your child"}: ${alert.reason}`,
        url: PARENT_ALERT_URL,
      });

      // Quiet hours never mute these: they're for parents, about a child's safety.
      const results = await Promise.allSettled(
        devices.map((device) =>
          send({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload),
        ),
      );
      const delivered = results.filter((result) => result.status === "fulfilled").length;
      if (delivered === 0) throw new Error("No parent device accepted the alert.");
    },
  };
}
