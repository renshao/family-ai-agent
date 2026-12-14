/**
 * Device link routes (mounted at `/api/device-links`; see `devices/links.ts`
 * for who may make links and why):
 * - `POST /` (any member): a link for yourself.
 * - `POST /members/:userId` (admin parents): a recovery link for a teen or kid.
 * - `GET /members/:userId` (parents): that member's recent links.
 * - `GET /:token` (public): preview on the new device.
 *
 * Using a link is `POST /api/auth/device-link/redeem`, in `auth/device-link-plugin.ts`.
 */
import type { DeviceLinkHistoryResponse, DeviceLinkResponse } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Database } from "../db/client.ts";
import { users } from "../db/schema/index.ts";
import { DeviceLinkError, createDeviceLink, listDeviceLinks, previewDeviceLink } from "../devices/links.ts";
import { requireMember, type AppEnv, type Member } from "./context.ts";

/** Member ids in paths are UUIDs; anything else is answered like an unknown member. */
const UserId = z.uuid();

/** Builds the device link routes. */
export function deviceLinkRoutes(deps: { db: Database; auth: Auth; config: Config }) {
  const { db, auth, config } = deps;
  const app = new Hono<AppEnv>();
  const signedIn = requireMember(auth, db);

  /** Makes a link for `targetUserId` on behalf of the signed-in member. */
  async function makeLink(c: Context<AppEnv>, member: Member, targetUserId: string) {
    try {
      // All permission checks (self, or admin for a teen or kid) are in createDeviceLink.
      const { token, expiresAt } = await createDeviceLink(db, {
        actor: { id: member.id, familyId: member.familyId, role: member.role, isAdmin: member.isAdmin },
        targetUserId,
      });
      const body: DeviceLinkResponse = { url: deviceLinkUrl(config, token), expiresAt: expiresAt.toISOString() };
      return c.json(body, 201);
    } catch (error) {
      if (error instanceof DeviceLinkError) {
        const status = error.code === "member_not_found" ? 404 : 403;
        return c.json({ error: error.code, message: error.message }, status);
      }
      throw error;
    }
  }

  app.post("/", signedIn, (c) => makeLink(c, c.get("member"), c.get("member").id));

  app.post("/members/:userId", signedIn, async (c) => {
    const userId = c.req.param("userId");
    if (!UserId.safeParse(userId).success) return c.json({ error: "member_not_found" }, 404);
    return await makeLink(c, c.get("member"), userId);
  });

  app.get("/members/:userId", signedIn, async (c) => {
    const member = c.get("member");
    // Any parent may see a member's device history (every parent gets the
    // new-device alerts); teens and kids may not.
    if (member.role !== "parent") return c.json({ error: "forbidden" }, 403);
    const userId = c.req.param("userId");
    if (!UserId.safeParse(userId).success) return c.json({ error: "member_not_found" }, 404);

    // Family scoping: only members of the reader's own family.
    const [target] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.familyId, member.familyId)))
      .limit(1);
    if (!target) return c.json({ error: "member_not_found" }, 404);

    const body: DeviceLinkHistoryResponse = {
      links: await listDeviceLinks(db, { familyId: member.familyId, userId: target.id }),
    };
    return c.json(body);
  });

  app.get("/:token", async (c) => {
    const preview = await previewDeviceLink(db, c.req.param("token"));
    if (!preview) return c.json({ error: "invalid_link" }, 404);
    return c.json(preview);
  });

  return app;
}

/** The link the new device opens; the web app's `/device/:token` page handles it. */
export function deviceLinkUrl(config: Pick<Config, "PUBLIC_URL">, token: string): string {
  return `${config.PUBLIC_URL}/device/${encodeURIComponent(token)}`;
}
