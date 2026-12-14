/**
 * Announcing that a device link was used, i.e. a new device can now act as a
 * member (see `devices/links.ts`):
 * - The member gets a system message in their private agent chat, so a link
 *   that leaked and was used by someone else doesn't go unnoticed.
 * - If the member is a teen or kid, every other active parent also gets a web
 *   push linking to that child's page, where the link history is shown. A
 *   child could share a link with a friend, who would then be in the family's
 *   chats as that child; parents must hear about every new device.
 *
 * Best effort: it runs after the device is signed in and never undoes that.
 * Failures are logged by the caller.
 */
import { isMinorRole } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { ensureAgentDm } from "../chat/conversations.ts";
import { postMessage } from "../chat/messages.ts";
import type { ChatServices } from "../chat/services.ts";
import { users } from "../db/schema/index.ts";
import { pushToParents } from "../push/parents.ts";
import type { PushSend } from "../push/web-push.ts";
import type { RedeemedDeviceLink } from "./links.ts";

/** Where the parents' push goes: the child's page in the parents' area. */
export function childPageUrl(userId: string): string {
  return `/parents/children/${userId}`;
}

/** Tells a member, and for a teen or kid their parents, that a device was added. */
export type DeviceAddedNotifier = (link: RedeemedDeviceLink) => Promise<void>;

/**
 * Creates the notifier used by the redeem endpoint.
 *
 * @param send Web-push transport for the parents' alert, or null when push is off.
 */
export function createDeviceAddedNotifier(chat: ChatServices, send: PushSend | null): DeviceAddedNotifier {
  return async (link) => {
    // Family-scoped lookups: both people must be in the link's family.
    const [member] = await chat.db
      .select({ id: users.id, familyId: users.familyId, role: users.role, displayName: users.displayName })
      .from(users)
      .where(and(eq(users.id, link.userId), eq(users.familyId, link.familyId)))
      .limit(1);
    if (!member) return;
    const [maker] =
      link.createdBy && link.createdBy !== link.userId
        ? await chat.db
            .select({ displayName: users.displayName })
            .from(users)
            .where(and(eq(users.id, link.createdBy), eq(users.familyId, link.familyId)))
            .limit(1)
        : [];

    // 1. The member: persisted, so they see it on every device, and it uses the
    //    normal message push.
    const madeBy = maker ? ` made by ${maker.displayName}` : "";
    const dm = await ensureAgentDm(chat.db, member);
    await postMessage(chat, {
      familyId: link.familyId,
      conversationId: dm.id,
      senderKind: "system",
      body:
        `A new device just signed in to your account with a device link${madeBy}. ` +
        (isMinorRole(member.role) ? "Your parents have been told. " : "") +
        "If that wasn't you, tell a parent right away.",
    });

    // 2. The parents, for teens and kids only. The admin who made a recovery
    //    link already knows, so they are skipped.
    if (isMinorRole(member.role) && send) {
      await pushToParents(
        chat.db,
        send,
        link.familyId,
        {
          title: `${member.displayName} added a new device`,
          body: maker
            ? `Signed in with a link made by ${maker.displayName}. Tap to see.`
            : `Signed in with a device link they made. Tap to see.`,
          url: childPageUrl(member.id),
        },
        { exceptUserId: maker ? link.createdBy : null },
      );
    }
  };
}
