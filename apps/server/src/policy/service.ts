/**
 * Member policies (PLAN.md §6): assigning role defaults, loading a member's
 * policy safely, parent edits, and computing the effective policy an agent
 * turn runs under.
 *
 * Safety-critical. Every query is scoped by `family_id`, so a policy can
 * never be read, edited or merged across families. Stored configs are
 * re-validated (shape and hard floors) on every read, and anything invalid
 * falls back to the role default rather than being trusted.
 */
import {
  DEFAULT_POLICY_NAMES,
  defaultPolicyConfig,
  mergePolicies,
  parsePolicyForRole,
  type EffectivePolicy,
  type PolicyConfig,
  type PolicyMember,
  type Role,
} from "@family-ai/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database, DbOrTx } from "../db/client.ts";
import { conversationMembers, conversations, policies, users } from "../db/schema/index.ts";
import { PolicyError } from "./errors.ts";

/** A member's policy as the rest of the server sees it: always valid for their role. */
export type MemberPolicy = {
  /** The member. */
  userId: string;
  /** The member's family. */
  familyId: string;
  /** The member's role; the config respects this role's hard floors. */
  role: Role;
  /** Stored policy row, or null if the member has none (the role default is in force). */
  policyId: string | null;
  /** Label shown to parents. The role default's name when the default is in force. */
  name: string;
  /** Revision of the stored row; 0 when no stored row is in force. */
  version: number;
  /** The config in force: the stored one if valid for the role, else the role default. */
  config: PolicyConfig;
  /** True when the stored config was missing or invalid and the role default is used instead. */
  usingRoleDefault: boolean;
};

/** The columns needed to resolve one member's policy. */
type PolicyRow = {
  /** Member id. */
  userId: string;
  /** Member's family. */
  familyId: string;
  /** Member's role. */
  role: Role;
  /** `users.policy_id`. */
  policyId: string | null;
  /** Joined policy's name; null if no policy row was joined. */
  policyName: string | null;
  /** Joined policy's version; null if no policy row was joined. */
  policyVersion: number | null;
  /** Joined policy's raw JSON; null if no policy row was joined. */
  policyConfig: unknown;
};

/**
 * Columns selected for {@link PolicyRow}. The policy join (see
 * {@link policyJoin}) also requires the policy to be in the member's family, so
 * a `policy_id` pointing into another family is treated as missing.
 */
const policyRowColumns = {
  userId: users.id,
  familyId: users.familyId,
  role: users.role,
  policyId: users.policyId,
  policyName: policies.name,
  policyVersion: policies.version,
  policyConfig: policies.config,
};

/** Join condition for a member's own policy, in their own family only. */
const policyJoin = and(eq(policies.id, users.policyId), eq(policies.familyId, users.familyId));

/**
 * Turns a raw row into a {@link MemberPolicy}, validating the stored config.
 *
 * Fail safe: if the policy is missing, or its JSON breaks the schema or the
 * role's hard floors (an old format, a manual edit, a bug), we log it and use
 * the role default instead. The default is the configuration designed to be
 * safe for that role, so the member keeps working under known-safe rules;
 * trusting the bad data could loosen a child's protections, and refusing to
 * run at all would lock a child out over a data error parents can't see.
 */
function resolvePolicyRow(row: PolicyRow): MemberPolicy {
  const base = { userId: row.userId, familyId: row.familyId, role: row.role };
  const fallback = (reason: string): MemberPolicy => {
    console.warn(`policy: using the ${row.role} default for user ${row.userId}: ${reason}`);
    return {
      ...base,
      policyId: row.policyId,
      name: DEFAULT_POLICY_NAMES[row.role],
      version: 0,
      config: defaultPolicyConfig(row.role),
      usingRoleDefault: true,
    };
  };

  if (row.policyId === null || row.policyName === null || row.policyVersion === null) {
    return fallback("no policy assigned in this family");
  }

  // Re-validate on every read: shape AND the hard floors for the member's
  // current role (a role change could make an old config unsafe).
  const parsed = parsePolicyForRole(row.policyConfig, row.role);
  if (!parsed.success) {
    return fallback(`stored policy is invalid (${parsed.error.issues.map((issue) => issue.message).join("; ")})`);
  }

  return {
    ...base,
    policyId: row.policyId,
    name: row.policyName,
    version: row.policyVersion,
    config: parsed.data,
    usingRoleDefault: false,
  };
}

/**
 * Creates a policy row holding the role default for a member and points the
 * member at it. Each member gets their own row, so editing one child's policy
 * never changes another's.
 *
 * @param db Database or transaction (call inside the transaction that creates the member).
 * @param input.familyId The member's family; the policy is created in the same family.
 * @returns Id of the new policy.
 * @throws Error if the member is not in `familyId` (nothing is assigned across families).
 */
export async function assignDefaultPolicy(
  db: DbOrTx,
  input: { familyId: string; userId: string; role: Role },
): Promise<string> {
  const [policy] = await db
    .insert(policies)
    .values({
      familyId: input.familyId,
      name: DEFAULT_POLICY_NAMES[input.role],
      config: defaultPolicyConfig(input.role),
    })
    .returning({ id: policies.id });
  if (!policy) throw new Error("Policy insert returned no row.");

  const updated = await db
    .update(users)
    .set({ policyId: policy.id, updatedAt: sql`now()` })
    .where(and(eq(users.id, input.userId), eq(users.familyId, input.familyId)))
    .returning({ id: users.id });
  if (updated.length === 0) throw new Error("Cannot assign a policy to a member outside the family.");

  return policy.id;
}

/**
 * Backfill: gives every member without a policy their role default. Run at
 * startup, so members created before the policy engine existed (or by any
 * path that skipped assignment) are covered.
 *
 * Each member is handled in its own transaction that locks the user row and
 * re-checks `policy_id IS NULL`, so two servers starting at once never create
 * two policies for one member.
 *
 * @returns How many members were assigned a policy.
 */
export async function assignMissingPolicies(db: Database): Promise<number> {
  const missing = await db
    .select({ id: users.id })
    .from(users)
    .where(isNull(users.policyId));

  let assigned = 0;
  for (const { id } of missing) {
    const didAssign = await db.transaction(async (tx) => {
      const [user] = await tx
        .select({ id: users.id, familyId: users.familyId, role: users.role })
        .from(users)
        .where(and(eq(users.id, id), isNull(users.policyId)))
        .for("update");
      if (!user) return false; // Someone else assigned one meanwhile.
      await assignDefaultPolicy(tx, { familyId: user.familyId, userId: user.id, role: user.role });
      return true;
    });
    if (didAssign) assigned += 1;
  }
  return assigned;
}

/**
 * Loads a member's policy, validated for their role. Never returns an invalid
 * or floor-breaking config: those fall back to the role default (see
 * {@link resolvePolicyRow}).
 *
 * @param input.familyId Family scope: a member of another family is "not found".
 * @throws PolicyError `member_not_found`.
 */
export async function loadMemberPolicy(
  db: DbOrTx,
  input: { familyId: string; userId: string },
): Promise<MemberPolicy> {
  const [row] = await db
    .select(policyRowColumns)
    .from(users)
    .leftJoin(policies, policyJoin)
    .where(and(eq(users.id, input.userId), eq(users.familyId, input.familyId)))
    .limit(1);
  if (!row) throw new PolicyError("member_not_found", "No such member in this family.");
  return resolvePolicyRow(row);
}

/**
 * Replaces a member's policy config, as a parent edit.
 *
 * Steps:
 * 1. Check the actor is an active admin of the same family. Routes check this
 *    too; repeating it here means no other caller can skip it.
 * 2. Lock the target member (in the family) so concurrent edits serialize.
 * 3. Validate the config's shape and the member's role's hard floors; a teen
 *    or kid config that breaks a floor is rejected with the reasons.
 * 4. Update the member's policy row (bumping `version` and `updated_at`), or
 *    create one if they have none (or theirs is missing).
 *
 * @param input.config Untrusted config, validated here.
 * @param input.actorId The parent making the change (logged for the audit trail).
 * @returns The member's policy as now stored.
 * @throws PolicyError `forbidden`, `member_not_found` or `invalid_policy` (with issues).
 */
export async function updateMemberPolicy(
  db: Database,
  input: { familyId: string; userId: string; config: unknown; actorId: string },
): Promise<MemberPolicy> {
  // Step 1: only an active admin of this family may change policies.
  const [actor] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, input.actorId),
        eq(users.familyId, input.familyId),
        eq(users.isAdmin, true),
        eq(users.status, "active"),
      ),
    )
    .limit(1);
  if (!actor) throw new PolicyError("forbidden", "Only a family admin can change policies.");

  await db.transaction(async (tx) => {
    // Step 2: the target must be in the same family; lock their row.
    const [target] = await tx
      .select({ id: users.id, role: users.role, policyId: users.policyId })
      .from(users)
      .where(and(eq(users.id, input.userId), eq(users.familyId, input.familyId)))
      .for("update");
    if (!target) throw new PolicyError("member_not_found", "No such member in this family.");

    // Step 3: shape + hard floors for the member's role (PLAN.md §6.4).
    const parsed = parsePolicyForRole(input.config, target.role);
    if (!parsed.success) {
      throw new PolicyError(
        "invalid_policy",
        "This policy isn't allowed for this member.",
        parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      );
    }

    // Step 4: update in place, scoped to the family, or create a row if none.
    if (target.policyId) {
      const updated = await tx
        .update(policies)
        .set({ config: parsed.data, version: sql`${policies.version} + 1`, updatedAt: sql`now()` })
        .where(and(eq(policies.id, target.policyId), eq(policies.familyId, input.familyId)))
        .returning({ id: policies.id });
      if (updated.length > 0) return;
    }
    const [created] = await tx
      .insert(policies)
      .values({ familyId: input.familyId, name: DEFAULT_POLICY_NAMES[target.role], config: parsed.data })
      .returning({ id: policies.id });
    if (!created) throw new Error("Policy insert returned no row.");
    await tx
      .update(users)
      .set({ policyId: created.id, updatedAt: sql`now()` })
      .where(and(eq(users.id, target.id), eq(users.familyId, input.familyId)));
  });

  console.info(`policy: user ${input.actorId} updated the policy of user ${input.userId}`);
  return loadMemberPolicy(db, { familyId: input.familyId, userId: input.userId });
}

/**
 * Computes the effective policy for one agent turn (PLAN.md §6.2, §7 step 1):
 * the merged policies of everyone currently in the conversation, with access
 * rules from the triggering member and the hard floors re-applied.
 *
 * Who counts: current human members only (`left_at IS NULL`), because they
 * are the ones who will read the reply. Members who left no longer constrain
 * it. Suspended members still count while they are in the conversation: it
 * can only make the merge stricter, never looser.
 *
 * Family scoping: the conversation, its membership rows and the members must
 * all be in `familyId`; anything else is ignored, so another family's
 * members can never loosen (or even influence) the merge.
 *
 * @throws PolicyError `not_in_conversation` if the triggering member is not a
 *   current member (the agent must not run for someone outside the room).
 */
export async function effectivePolicyForConversation(
  db: DbOrTx,
  input: { familyId: string; conversationId: string; triggeringUserId: string },
): Promise<EffectivePolicy> {
  const rows = await db
    .select(policyRowColumns)
    .from(conversationMembers)
    .innerJoin(
      conversations,
      and(eq(conversations.id, conversationMembers.conversationId), eq(conversations.familyId, input.familyId)),
    )
    .innerJoin(users, and(eq(users.id, conversationMembers.userId), eq(users.familyId, input.familyId)))
    .leftJoin(policies, policyJoin)
    .where(
      and(
        eq(conversationMembers.conversationId, input.conversationId),
        eq(conversationMembers.familyId, input.familyId),
        isNull(conversationMembers.leftAt),
      ),
    )
    .orderBy(users.id);

  if (!rows.some((row) => row.userId === input.triggeringUserId)) {
    throw new PolicyError("not_in_conversation", "The triggering member is not in this conversation.");
  }

  // Each member's config is validated for their own role before merging
  // (invalid ones fall back to the role default), then the merge re-applies
  // the floors for the strictest role present.
  const members: PolicyMember[] = rows.map((row) => {
    const policy = resolvePolicyRow(row);
    return { userId: policy.userId, role: policy.role, config: policy.config };
  });
  return mergePolicies(members, input.triggeringUserId);
}
