/**
 * `GET /api/me`: the signed-in member and their family.
 */
import type { MeResponse } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { families } from "../db/schema/index.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** Builds the `/api/me` route. */
export function meRoutes(deps: { db: Database; auth: Auth }) {
  const app = new Hono<AppEnv>();

  app.get("/", requireMember(deps.auth, deps.db), async (c) => {
    const member = c.get("member");
    const [family] = await deps.db
      .select({ name: families.name })
      .from(families)
      .where(eq(families.id, member.familyId))
      .limit(1);

    const body: MeResponse = {
      id: member.id,
      familyId: member.familyId,
      familyName: family?.name ?? "",
      handle: member.handle,
      displayName: member.displayName,
      role: member.role,
      isAdmin: member.isAdmin,
    };
    return c.json(body);
  });

  return app;
}
