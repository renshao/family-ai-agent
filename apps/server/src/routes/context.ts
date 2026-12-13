/**
 * Request context shared by all API routes, and the middleware that
 * identifies the signed-in member.
 */
import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { users } from "../db/schema/index.ts";

/** The signed-in member, as loaded from our own `users` table. */
export type Member = typeof users.$inferSelect;

/** Hono environment: values that middleware sets on the request context. */
export type AppEnv = {
  Variables: {
    /** The signed-in, active member. Set by {@link requireMember}. */
    member: Member;
  };
};

/**
 * Middleware that rejects the request unless it comes from a signed-in,
 * active member, then exposes that member as `c.get("member")`.
 *
 * The member row is read fresh from the database on every request rather than
 * trusted from the session, so suspensions and role changes apply immediately.
 */
export function requireMember(auth: Auth, db: Database) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "unauthorized" }, 401);

    const [member] = await db.select().from(users).where(eq(users.id, session.user.id)).limit(1);
    if (!member || member.status !== "active") return c.json({ error: "unauthorized" }, 401);

    c.set("member", member);
    await next();
  });
}

/**
 * Middleware (after {@link requireMember}) that only lets family admins
 * through. Admins are always parents: a database check constraint guarantees it.
 */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get("member").isAdmin) return c.json({ error: "forbidden" }, 403);
  await next();
});
