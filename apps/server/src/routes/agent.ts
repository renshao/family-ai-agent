/**
 * The family agent's profile, mounted at `/api/agent`:
 * - `GET /` (parents): name, @handle and persona text.
 * - `PUT /` (admin parents): replace them. The persona is length-bounded
 *   (`PERSONA_MAX_LENGTH`) and only ever shapes tone: `agent/prompt.ts` puts
 *   it last, below the safety and policy rules, in a section that says it
 *   never overrides them. A handle change goes through the family handle
 *   registry, so it can't collide with a member's handle (409 `handle_taken`).
 *
 * Teens and kids get 403: the persona is the parents' instructions to the agent.
 * Family scoping: the agent is looked up by the caller's family only.
 */
import { UpdateAgentProfileRequest, type AgentProfile } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { Auth } from "../auth/auth.ts";
import type { Database, DbOrTx } from "../db/client.ts";
import { agents } from "../db/schema/index.ts";
import { HandleChangeError, changeHandle } from "../family/handles.ts";
import { requireAdmin, requireMember, type AppEnv } from "./context.ts";

/** Lets only parents through (after {@link requireMember}). */
const requireParent = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("member").role !== "parent") return c.json({ error: "forbidden" }, 403);
  await next();
});

/** The family's agent (the MVP has exactly one), or undefined. */
async function familyAgent(db: DbOrTx, familyId: string) {
  const [agent] = await db.select().from(agents).where(eq(agents.familyId, familyId)).limit(1);
  return agent;
}

/** Converts a row to the API shape. */
function toProfile(agent: typeof agents.$inferSelect): AgentProfile {
  return { id: agent.id, name: agent.name, handle: agent.handle, personaPrompt: agent.personaPrompt };
}

/** Builds the agent profile routes. */
export function agentRoutes(deps: { db: Database; auth: Auth }) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db), requireParent);

  app.get("/", async (c) => {
    const agent = await familyAgent(db, c.get("member").familyId);
    if (!agent) return c.json({ error: "not_found" }, 404);
    return c.json(toProfile(agent));
  });

  app.put("/", requireAdmin, async (c) => {
    const parsed = UpdateAgentProfileRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const familyId = c.get("member").familyId;
    try {
      const updated = await db.transaction(async (tx) => {
        const agent = await familyAgent(tx, familyId);
        if (!agent) return null;
        // The handle lives in the registry and on the agent row; both change together.
        if (agent.handle !== parsed.data.handle) {
          await changeHandle(tx, { familyId, ownerKind: "agent", ownerId: agent.id, handle: parsed.data.handle });
        }
        const [row] = await tx
          .update(agents)
          .set({ name: parsed.data.name, personaPrompt: parsed.data.personaPrompt })
          .where(eq(agents.id, agent.id))
          .returning();
        return row ?? null;
      });
      if (!updated) return c.json({ error: "not_found" }, 404);
      console.info(`agent: user ${c.get("member").id} updated the agent profile of family ${familyId}`);
      return c.json(toProfile(updated));
    } catch (error) {
      if (error instanceof HandleChangeError) {
        return c.json({ error: error.code, message: error.message }, error.code === "handle_taken" ? 409 : 404);
      }
      throw error;
    }
  });

  return app;
}
