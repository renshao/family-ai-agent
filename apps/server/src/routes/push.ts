/**
 * Web push registration, for signed-in active members:
 *
 * - `GET    /api/push/key`            VAPID public key (404 `push_disabled` if not configured)
 * - `POST   /api/push/subscriptions`  register this device (idempotent per endpoint)
 * - `DELETE /api/push/subscriptions`  unregister this device
 *
 * Sending is done by the notifier in `src/push/notifier.ts`.
 */
import { PushSubscribeRequest, PushUnsubscribeRequest, type PushKeyResponse } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { ChatServices } from "../chat/services.ts";
import { pushSubscriptions } from "../db/schema/index.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** Longest user agent string stored with a subscription, in characters. */
const USER_AGENT_MAX_LENGTH = 300;

/** Builds the push routes, mounted at `/api/push`. */
export function pushRoutes(deps: { auth: Auth; chat: ChatServices }) {
  const { db, vapidPublicKey } = deps.chat;
  const app = new Hono<AppEnv>();
  const member = requireMember(deps.auth, db);

  app.get("/key", member, (c) => {
    if (!vapidPublicKey) return c.json({ error: "push_disabled", message: "Push is not set up on this server." }, 404);
    const body: PushKeyResponse = { publicKey: vapidPublicKey };
    return c.json(body);
  });

  app.post("/subscriptions", member, async (c) => {
    if (!vapidPublicKey) return c.json({ error: "push_disabled", message: "Push is not set up on this server." }, 404);
    const parsed = PushSubscribeRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);

    const me = c.get("member");
    const values = {
      familyId: me.familyId,
      userId: me.id,
      endpoint: parsed.data.endpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
      userAgent: c.req.header("user-agent")?.slice(0, USER_AGENT_MAX_LENGTH) ?? null,
    };
    // An endpoint identifies one browser install. If another member used to
    // be signed in on this device, the subscription now belongs to the
    // current member (and their family), so the previous member's
    // notifications stop arriving on a device they no longer use.
    await db
      .insert(pushSubscriptions)
      .values(values)
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { ...values, lastUsedAt: null } });
    return c.body(null, 204);
  });

  app.delete("/subscriptions", member, async (c) => {
    const parsed = PushUnsubscribeRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const me = c.get("member");
    // Only the caller's own subscription; never someone else's device.
    await db
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.endpoint, parsed.data.endpoint), eq(pushSubscriptions.userId, me.id)));
    return c.body(null, 204);
  });

  return app;
}
