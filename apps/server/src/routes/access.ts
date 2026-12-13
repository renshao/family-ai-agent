/**
 * `GET /api/access/me` (any member): where the signed-in member stands with
 * their own access rules right now: quiet hours, turns used and left, active
 * grants. The kid screens use it to explain limits in plain words and to
 * decide whether "Ask a parent for more time" asks for minutes or turns.
 *
 * Only the caller's own status is ever returned. The hidden daily cost cap
 * is deliberately not reported (PLAN.md §6.1: it is a hidden backstop).
 */
import type { AccessStatusResponse } from "@family-ai/shared";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { families, usageDaily } from "../db/schema/index.ts";
import { activeGrantTotals } from "../policy/grants.ts";
import { loadMemberPolicy } from "../policy/service.ts";
import { localDateFor, quietHoursStatus } from "../policy/time-gate.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** Builds the access routes, mounted at `/api/access`. */
export function accessRoutes(deps: { db: Database; auth: Auth; now?: () => Date }) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db));

  app.get("/me", async (c) => {
    const member = c.get("member");
    const now = deps.now?.() ?? new Date();
    const [family] = await db
      .select({ timezone: families.timezone })
      .from(families)
      .where(eq(families.id, member.familyId))
      .limit(1);
    if (!family) return c.json({ error: "not_found" }, 404);

    // The same inputs the time gate uses, for the same member and day.
    const policy = await loadMemberPolicy(db, { familyId: member.familyId, userId: member.id });
    const grants = await activeGrantTotals(db, { familyId: member.familyId, userId: member.id, now });
    const quiet = quietHoursStatus({
      timezone: family.timezone,
      quietHours: policy.config.access.quietHours,
      now,
      extraMinutes: grants.extraMinutes,
    });
    const localDate = localDateFor(family.timezone, now);
    const [usage] = await db
      .select({ turns: usageDaily.turns })
      .from(usageDaily)
      .where(
        and(
          eq(usageDaily.userId, member.id),
          eq(usageDaily.familyId, member.familyId),
          eq(usageDaily.localDate, localDate),
        ),
      )
      .limit(1);
    const turnsUsedToday = usage?.turns ?? 0;
    const limit = policy.config.access.dailyTurnLimit;

    const body: AccessStatusResponse = {
      quietNow: quiet.quiet,
      quietUntil: quiet.quiet ? quiet.endsAt.toISOString() : null,
      turnsUsedToday,
      dailyTurnLimit: limit,
      extraTurns: grants.extraTurns,
      extraMinutes: grants.extraMinutes,
      turnLimitReached: limit !== null && turnsUsedToday >= limit + grants.extraTurns,
    };
    return c.json(body);
  });

  return app;
}
