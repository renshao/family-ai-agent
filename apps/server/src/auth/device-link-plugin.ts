/**
 * better-auth plugin adding `POST /api/auth/device-link/redeem`: uses a device
 * link and signs this device in as the link's member, who then saves a passkey
 * here (see `devices/links.ts`).
 *
 * Like invite acceptance, it lives inside better-auth so the session is
 * created and its cookie set exactly as for any other sign-in, including the
 * session hook in auth.ts that refuses suspended members.
 */
import { RedeemDeviceLinkRequest } from "@family-ai/shared";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Database } from "../db/client.ts";
import { DeviceLinkError, redeemDeviceLink, type RedeemedDeviceLink } from "../devices/links.ts";

/**
 * Creates the device-link plugin.
 *
 * @param db Database used to redeem the link.
 * @param onRedeemed Announces the new device (to the member, and to parents for
 *   teens and kids). Runs after the sign-in; a failure is logged, never undoes it.
 */
export function deviceLinkPlugin(db: Database, onRedeemed?: (link: RedeemedDeviceLink) => Promise<void>) {
  return {
    id: "device-link",
    endpoints: {
      redeemDeviceLink: createAuthEndpoint(
        "/device-link/redeem",
        { method: "POST", body: RedeemDeviceLinkRequest },
        async (ctx) => {
          // 1. Claim the link. Single use, expiry and the member still being
          //    active are all checked in one statement in redeemDeviceLink.
          let link: RedeemedDeviceLink;
          try {
            link = await redeemDeviceLink(db, ctx.body.token);
          } catch (error) {
            if (error instanceof DeviceLinkError) {
              throw new APIError("BAD_REQUEST", { code: error.code, message: error.message });
            }
            throw error;
          }

          // 2. Sign this device in as the member.
          const session = await ctx.context.internalAdapter.createSession(link.userId);
          const user = await ctx.context.internalAdapter.findUserById(link.userId);
          if (!session || !user) {
            throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not start a session." });
          }
          await setSessionCookie(ctx, { session, user });

          // 3. Announce it. Awaited so tests see it, but a failure must not
          //    turn a completed sign-in into an error for the device.
          if (onRedeemed) {
            await onRedeemed(link).catch((error: unknown) => {
              console.error("Couldn't announce a new device", error);
            });
          }

          return ctx.json({ ok: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
