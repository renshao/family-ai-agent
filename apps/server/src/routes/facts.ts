/**
 * Family profile routes, for parents only:
 * - `GET /api/facts`: every fact in the family.
 * - `POST /api/facts`: add a fact.
 * - `PUT /api/facts/:id`: edit a fact.
 * - `DELETE /api/facts/:id`: remove a fact.
 *
 * Teens and kids get 403: some facts are deliberately kept from them (e.g.
 * birthday presents), and the list itself would reveal that.
 */
import { FactInput } from "@family-ai/shared";
import { z } from "zod";
import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { FactError, createFact, deleteFact, listFacts, updateFact } from "../facts/service.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** HTTP status for each fact error. */
const STATUS_BY_CODE = { not_found: 404, invalid_audience: 400, too_many_facts: 409 } as const;

/** Lets only parents through (after {@link requireMember}). */
const requireParent = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("member").role !== "parent") return c.json({ error: "forbidden" }, 403);
  await next();
});

/** Route ids must be UUIDs; anything else is simply "not found" (and never reaches Postgres). */
const FactId = z.uuid();

/** Turns a FactError into its HTTP response; rethrows anything else. */
function factErrorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof FactError) {
    return c.json({ error: error.code, message: error.message }, STATUS_BY_CODE[error.code]);
  }
  throw error;
}

/** Builds the fact routes, mounted at `/api/facts`. */
export function factRoutes(deps: { db: Database; auth: Auth }) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db), requireParent);

  app.get("/", async (c) => c.json({ facts: await listFacts(db, c.get("member").familyId) }));

  app.post("/", async (c) => {
    const parsed = FactInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const member = c.get("member");
    try {
      const fact = await createFact(db, { ...parsed.data, familyId: member.familyId, createdBy: member.id });
      return c.json(fact, 201);
    } catch (error) {
      return factErrorResponse(c, error);
    }
  });

  app.put("/:id", async (c) => {
    if (!FactId.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
    const parsed = FactInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    try {
      const fact = await updateFact(db, {
        ...parsed.data,
        familyId: c.get("member").familyId,
        factId: c.req.param("id"),
      });
      return c.json(fact);
    } catch (error) {
      return factErrorResponse(c, error);
    }
  });

  app.delete("/:id", async (c) => {
    if (!FactId.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
    try {
      await deleteFact(db, { familyId: c.get("member").familyId, factId: c.req.param("id") });
      return c.json({ ok: true });
    } catch (error) {
      return factErrorResponse(c, error);
    }
  });

  return app;
}
