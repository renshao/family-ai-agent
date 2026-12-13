/**
 * better-auth plugin adding `POST /api/auth/invite/accept`: redeems an invite
 * and signs the new member in on this device.
 *
 * It lives inside better-auth (rather than as a plain Hono route) so the
 * session is created and its cookie set exactly as for any other sign-in.
 * The device then registers a passkey using that session.
 */
import { AcceptInviteRequest } from "@family-ai/shared";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Database } from "../db/client.ts";
import { InviteError, redeemInvite } from "../invites/service.ts";

/**
 * Creates the invite-acceptance plugin.
 *
 * @param db Database used to redeem the invite (in one transaction).
 */
export function inviteSignupPlugin(db: Database) {
  return {
    id: "invite-signup",
    endpoints: {
      acceptInvite: createAuthEndpoint(
        "/invite/accept",
        { method: "POST", body: AcceptInviteRequest },
        async (ctx) => {
          // 1. Create the account. All validation and the single-use claim
          //    happen inside redeemInvite's transaction.
          let userId: string;
          try {
            ({ userId } = await redeemInvite(db, ctx.body));
          } catch (error) {
            if (error instanceof InviteError) {
              throw new APIError("BAD_REQUEST", { code: error.code, message: error.message });
            }
            throw error;
          }

          // 2. Sign the new member in. createSession runs the session hooks
          //    in auth.ts, so a suspended account could not get a session here either.
          const session = await ctx.context.internalAdapter.createSession(userId);
          const user = await ctx.context.internalAdapter.findUserById(userId);
          if (!session || !user) {
            throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not start a session." });
          }
          await setSessionCookie(ctx, { session, user });

          return ctx.json({ ok: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
