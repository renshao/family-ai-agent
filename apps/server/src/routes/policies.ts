/**
 * Policy routes, mounted at `/api/policies`:
 * - `GET /me` (any member): their own policy, plus for teens and kids the
 *   sentence saying what their parents can see (PLAN.md §6.5).
 * - `GET /members/:userId` (admins): a member's policy.
 * - `PUT /members/:userId` (admins): replace a member's policy; 400 with
 *   issues if it breaks the shape or the member's hard floors.
 * - `POST /members/:userId/grants` (admins): grant extra turns or time.
 *
 * Family scoping: every member lookup is restricted to the signed-in
 * member's own family, so a parent can never read or change another family's
 * policies; a member of another family is simply "not found" (404), which
 * also reveals nothing about whether that id exists.
 */
import {
  CreateGrantRequest,
  UpdateMemberPolicyRequest,
  describeParentVisibility,
  isMinorRole,
  type GrantResponse,
  type MemberPolicyResponse,
  type MyPolicyResponse,
} from "@family-ai/shared";
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { PolicyError } from "../policy/errors.ts";
import { extraTimeExpiry, extraTurnsExpiry } from "../approvals/builtin-handlers.ts";
import { families } from "../db/schema/index.ts";
import { createGrant } from "../policy/grants.ts";
import { loadMemberPolicy, updateMemberPolicy, type MemberPolicy } from "../policy/service.ts";
import { requireAdmin, requireMember, type AppEnv } from "./context.ts";

/** HTTP status for each policy error code. */
const STATUS_BY_CODE = {
  member_not_found: 404,
  invalid_policy: 400,
  forbidden: 403,
  not_in_conversation: 404,
  invalid_grant: 400,
} as const;

/** Route ids must be UUIDs; anything else is "not found" and never reaches Postgres. */
const UserId = z.uuid();

/** Turns a PolicyError into its HTTP response; rethrows anything else. */
function policyErrorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof PolicyError) {
    return c.json(
      { error: error.code, message: error.message, ...(error.issues.length > 0 ? { issues: error.issues } : {}) },
      STATUS_BY_CODE[error.code],
    );
  }
  throw error;
}

/** Converts a loaded policy to the admin API shape. */
function toMemberPolicyResponse(policy: MemberPolicy): MemberPolicyResponse {
  return {
    userId: policy.userId,
    role: policy.role,
    policyId: policy.policyId,
    name: policy.name,
    version: policy.version,
    config: policy.config,
    usingRoleDefault: policy.usingRoleDefault,
  };
}

/** Builds the policy routes, mounted at `/api/policies`. */
export function policyRoutes(deps: { db: Database; auth: Auth }) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db));

  app.get("/me", async (c) => {
    const member = c.get("member");
    const policy = await loadMemberPolicy(db, { familyId: member.familyId, userId: member.id });
    const body: MyPolicyResponse = {
      role: policy.role,
      config: policy.config,
      // Transparency for minors: they can see what their parents can see.
      parentVisibility: isMinorRole(policy.role) ? describeParentVisibility(policy.config.oversight) : null,
    };
    return c.json(body);
  });

  // Everything under /members is for family admins only.
  app.use("/members/*", requireAdmin);

  app.get("/members/:userId", async (c) => {
    const userId = c.req.param("userId");
    if (!UserId.safeParse(userId).success) return c.json({ error: "member_not_found" }, 404);
    try {
      // Scoped to the admin's own family.
      const policy = await loadMemberPolicy(db, { familyId: c.get("member").familyId, userId });
      return c.json(toMemberPolicyResponse(policy));
    } catch (error) {
      return policyErrorResponse(c, error);
    }
  });

  app.put("/members/:userId", async (c) => {
    const userId = c.req.param("userId");
    if (!UserId.safeParse(userId).success) return c.json({ error: "member_not_found" }, 404);
    const parsed = UpdateMemberPolicyRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);

    const member = c.get("member");
    try {
      // The service re-checks the actor and validates the hard floors for the target's role.
      const policy = await updateMemberPolicy(db, {
        familyId: member.familyId,
        userId,
        config: parsed.data.config,
        actorId: member.id,
      });
      return c.json(toMemberPolicyResponse(policy));
    } catch (error) {
      return policyErrorResponse(c, error);
    }
  });

  app.post("/members/:userId/grants", async (c) => {
    const userId = c.req.param("userId");
    if (!UserId.safeParse(userId).success) return c.json({ error: "member_not_found" }, 404);
    const parsed = CreateGrantRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);

    try {
      const familyId = c.get("member").familyId;
      const expiresAt = parsed.data.expiresAt
        ? new Date(parsed.data.expiresAt)
        : await defaultGrantExpiry(db, { familyId, userId, kind: parsed.data.kind });
      // Grants change access limits only, never the policy (see policy/grants.ts).
      const grant = await createGrant(db, {
        familyId,
        userId,
        kind: parsed.data.kind,
        amount: parsed.data.amount,
        expiresAt,
      });
      const body: GrantResponse = {
        id: grant.id,
        userId: grant.userId,
        kind: grant.kind,
        amount: grant.amount,
        expiresAt: grant.expiresAt.toISOString(),
        approvalId: grant.approvalId,
        createdAt: grant.createdAt.toISOString(),
      };
      return c.json(body, 201);
    } catch (error) {
      return policyErrorResponse(c, error);
    }
  });

  return app;
}

/**
 * When a grant made without an explicit expiry ends, computed in the family's
 * time zone (not the parent's device clock): extra turns at local midnight,
 * extra time when tonight's quiet hours end. Same rules as approved requests.
 *
 * @throws PolicyError `member_not_found` if the member isn't in the family.
 */
async function defaultGrantExpiry(
  db: Database,
  input: { familyId: string; userId: string; kind: "extra_turns" | "extra_time" },
): Promise<Date> {
  const member = await loadMemberPolicy(db, { familyId: input.familyId, userId: input.userId });
  const [family] = await db
    .select({ timezone: families.timezone })
    .from(families)
    .where(eq(families.id, input.familyId))
    .limit(1);
  const timezone = family?.timezone ?? "UTC";
  const now = new Date();
  return input.kind === "extra_turns"
    ? extraTurnsExpiry(timezone, now)
    : extraTimeExpiry(timezone, member.config.access.quietHours, now);
}
