/**
 * Invite routes:
 * - `POST /api/invites` (admin parents): create an invite link.
 * - `GET /api/invites/:token` (public): preview an invite before accepting.
 *
 * Accepting is `POST /api/auth/invite/accept`, in `src/auth/invite-plugin.ts`.
 */
import { CreateInviteRequest, type CreateInviteResponse, type InvitePreview } from "@family-ai/shared";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Database } from "../db/client.ts";
import { InviteError, createInvite, findOpenInvite } from "../invites/service.ts";
import { requireAdmin, requireMember, type AppEnv } from "./context.ts";

/** Builds the invite routes, mounted at `/api/invites`. */
export function inviteRoutes(deps: { db: Database; auth: Auth; config: Config }) {
  const { db, auth, config } = deps;
  const app = new Hono<AppEnv>();

  app.post("/", requireMember(auth, db), requireAdmin, async (c) => {
    const parsed = CreateInviteRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    }

    const member = c.get("member");
    try {
      // The new member always joins the inviter's own family.
      const { token, expiresAt } = await createInvite(db, {
        ...parsed.data,
        familyId: member.familyId,
        createdBy: member.id,
      });
      const body: CreateInviteResponse = {
        inviteUrl: inviteUrl(config, token),
        expiresAt: expiresAt.toISOString(),
      };
      return c.json(body, 201);
    } catch (error) {
      if (error instanceof InviteError) return c.json({ error: error.code, message: error.message }, 409);
      throw error;
    }
  });

  app.get("/:token", async (c) => {
    const invite = await findOpenInvite(db, c.req.param("token"));
    if (!invite) return c.json({ error: "invalid_invite" }, 404);

    const body: InvitePreview = { ...invite, needsEmail: invite.role === "parent" };
    return c.json(body);
  });

  return app;
}

/** The link an invitee opens; the web app's `/invite/:token` page handles it. */
export function inviteUrl(config: Pick<Config, "PUBLIC_URL">, token: string): string {
  return `${config.PUBLIC_URL}/invite/${encodeURIComponent(token)}`;
}
