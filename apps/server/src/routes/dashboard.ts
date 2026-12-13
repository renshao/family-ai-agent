/**
 * Parent dashboard routes, mounted at `/api/dashboard` (parents only; teens
 * and kids get 403):
 * - `GET /usage?days=7`: usage per member per family-local day.
 * - `GET /flagged?include=unreviewed|all&limit&before`: flagged, blocked and
 *   distress items about teens and kids, undelivered alerts first.
 * - `POST /flagged/:id/review`: mark an item reviewed (or not) by the caller.
 * - `GET /turns?userId&limit&before`: the agent-turn audit log with tool calls.
 * - `GET /turns/:id/policy`: the merged policy a turn ran under.
 * - `GET /children/:id/conversations`: a child's conversations, per their
 *   `parentVisibility`.
 * - `GET /children/:id/conversations/:conversationId`: one of them, each
 *   message revealed or withheld per the visibility rules.
 * - `GET /digests`: stored weekly summaries.
 *
 * Why all parents and not only admins: see `dashboard/service.ts`. Family
 * scoping: every call uses the signed-in parent's family only.
 */
import {
  AuditQuery,
  FlaggedQuery,
  ReviewFlaggedRequest,
  UsageQuery,
  type TurnPolicyResponse,
  type WeeklyDigestListResponse,
} from "@family-ai/shared";
import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import {
  DashboardError,
  familyUsage,
  listChildConversations,
  listDigests,
  listFlagged,
  listTurns,
  readChildConversation,
  reviewFlagged,
  turnPolicy,
} from "../dashboard/service.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** HTTP status for each dashboard error code. */
const STATUS_BY_CODE = { not_found: 404, not_visible: 403 } as const;

/** Route ids must be UUIDs; anything else is "not found" and never reaches Postgres. */
const Id = z.uuid();

/**
 * Lets only parents through (after {@link requireMember}). Teens and kids
 * never see the dashboard: it is about them, and some of it (other
 * children's alerts) is not theirs to see.
 */
const requireParent = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("member").role !== "parent") return c.json({ error: "forbidden" }, 403);
  await next();
});

/** Turns a DashboardError into its HTTP response; rethrows anything else. */
function dashboardErrorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof DashboardError) {
    return c.json({ error: error.code, message: error.message }, STATUS_BY_CODE[error.code]);
  }
  throw error;
}

/** Builds the dashboard routes. `now` is injectable for tests. */
export function dashboardRoutes(deps: { db: Database; auth: Auth; now?: () => Date }) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db), requireParent);

  app.get("/usage", async (c) => {
    const query = UsageQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_request", issues: query.error.issues }, 400);
    const now = deps.now?.() ?? new Date();
    return c.json(await familyUsage(db, { familyId: c.get("member").familyId, days: query.data.days, now }));
  });

  app.get("/flagged", async (c) => {
    const query = FlaggedQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_request", issues: query.error.issues }, 400);
    return c.json(await listFlagged(db, { familyId: c.get("member").familyId, ...query.data }));
  });

  app.post("/flagged/:id/review", async (c) => {
    const id = c.req.param("id");
    if (!Id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const parsed = ReviewFlaggedRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const member = c.get("member");
    try {
      // The reviewer is always the caller, never a value from the request.
      await reviewFlagged(db, { familyId: member.familyId, eventId: id, reviewerId: member.id, reviewed: parsed.data.reviewed });
      return c.json({ ok: true });
    } catch (error) {
      return dashboardErrorResponse(c, error);
    }
  });

  app.get("/turns", async (c) => {
    const query = AuditQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_request", issues: query.error.issues }, 400);
    const member = c.get("member");
    return c.json(await listTurns(db, { familyId: member.familyId, readerId: member.id, ...query.data }));
  });

  app.get("/turns/:id/policy", async (c) => {
    const id = c.req.param("id");
    if (!Id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    try {
      const policySnapshot = await turnPolicy(db, { familyId: c.get("member").familyId, turnId: id });
      const body: TurnPolicyResponse = { turnId: id, policySnapshot };
      return c.json(body);
    } catch (error) {
      return dashboardErrorResponse(c, error);
    }
  });

  app.get("/children/:id/conversations", async (c) => {
    const id = c.req.param("id");
    if (!Id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    try {
      return c.json(await listChildConversations(db, { familyId: c.get("member").familyId, childId: id }));
    } catch (error) {
      return dashboardErrorResponse(c, error);
    }
  });

  app.get("/children/:id/conversations/:conversationId", async (c) => {
    const { id, conversationId } = c.req.param();
    if (!Id.safeParse(id).success || !Id.safeParse(conversationId).success) return c.json({ error: "not_found" }, 404);
    const member = c.get("member");
    try {
      return c.json(
        await readChildConversation(db, { familyId: member.familyId, childId: id, conversationId, readerId: member.id }),
      );
    } catch (error) {
      return dashboardErrorResponse(c, error);
    }
  });

  app.get("/digests", async (c) => {
    const body: WeeklyDigestListResponse = { digests: await listDigests(db, c.get("member").familyId) };
    return c.json(body);
  });

  return app;
}
