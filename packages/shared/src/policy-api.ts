/**
 * Request and response shapes for the policy API (`/api/policies`).
 *
 * Parents (admins) read and edit each member's policy and grant temporary
 * extra time or turns; every member can read their own policy, and teens and
 * kids also get the sentence saying what their parents can see (PLAN.md §6.5).
 */
import { z } from "zod";
import { POLICY_GRANT_KINDS, ROLES } from "./enums.ts";
import { PolicyConfig } from "./policy.ts";

/** Most extra turns one grant may add (a sanity bound against typos like 1000). */
export const MAX_GRANT_EXTRA_TURNS = 200;

/** Most minutes one `extra_time` grant may delay quiet hours by (12 hours). */
export const MAX_GRANT_EXTRA_MINUTES = 12 * 60;

/** Longest a grant may stay active, in days. Grants are meant to be temporary. */
export const MAX_GRANT_DAYS = 7;

/** Response of `GET /api/policies/members/:userId` and `PUT` on the same path (admins only). */
export const MemberPolicyResponse = z.object({
  /** The member the policy belongs to. */
  userId: z.string(),
  /** The member's role; decides which hard floors the policy must respect. */
  role: z.enum(ROLES),
  /** Id of the stored policy row, or null if the member has none yet. */
  policyId: z.string().nullable(),
  /** Label shown to parents, e.g. "Kid default". */
  name: z.string(),
  /** Revision number of the stored policy; 0 when there is no stored policy. */
  version: z.number().int(),
  /** The config in force for the member. */
  config: PolicyConfig,
  /**
   * True when the stored policy was missing, unreadable or broke a hard floor,
   * so the role default is in force instead. Parents should re-save it.
   */
  usingRoleDefault: z.boolean(),
});
export type MemberPolicyResponse = z.infer<typeof MemberPolicyResponse>;

/** Response of `GET /api/policies/me`: the signed-in member's own policy. */
export const MyPolicyResponse = z.object({
  /** The member's role. */
  role: z.enum(ROLES),
  /** The config in force for the member. */
  config: PolicyConfig,
  /**
   * For teens and kids, the sentence saying what their parents can see, e.g.
   * "Your parents see: flagged messages and a weekly usage summary."
   * Null for parents, who have no parental oversight.
   */
  parentVisibility: z.string().nullable(),
});
export type MyPolicyResponse = z.infer<typeof MyPolicyResponse>;

/**
 * Body of `PUT /api/policies/members/:userId`. The shape is checked here; the
 * server also checks the member's role's hard floors and answers 400 with the
 * issues if any is broken.
 */
export const UpdateMemberPolicyRequest = z.object({
  /** The complete new config (not a patch), so what is saved is exactly what was reviewed. */
  config: PolicyConfig,
});
export type UpdateMemberPolicyRequest = z.infer<typeof UpdateMemberPolicyRequest>;

/** Body of `POST /api/policies/members/:userId/grants`. */
export const CreateGrantRequest = z
  .object({
    /** `extra_turns` (more agent turns today) or `extra_time` (quiet hours start later). */
    kind: z.enum(POLICY_GRANT_KINDS),
    /** Number of turns for `extra_turns`, minutes for `extra_time`. */
    amount: z.number().int().positive(),
    /**
     * When the grant stops applying (ISO 8601 with offset). Must be in the
     * future, within {@link MAX_GRANT_DAYS}. Omit it to let the server pick, in
     * the family's time zone: midnight for extra turns, the end of tonight's
     * quiet hours for extra time.
     */
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((grant, ctx) => {
    const max = grant.kind === "extra_turns" ? MAX_GRANT_EXTRA_TURNS : MAX_GRANT_EXTRA_MINUTES;
    if (grant.amount > max) {
      ctx.addIssue({ code: "custom", path: ["amount"], message: `At most ${max} for ${grant.kind}.` });
    }
  });
export type CreateGrantRequest = z.infer<typeof CreateGrantRequest>;

/** Response of `POST /api/policies/members/:userId/grants`: the created grant. */
export const GrantResponse = z.object({
  /** Grant id. */
  id: z.string(),
  /** Member who receives the grant. */
  userId: z.string(),
  /** Kind of grant. */
  kind: z.enum(POLICY_GRANT_KINDS),
  /** Turns or minutes, depending on `kind`. */
  amount: z.number().int(),
  /** When the grant stops applying (ISO 8601). */
  expiresAt: z.string(),
  /** The approval request that led to the grant, if any. */
  approvalId: z.string().nullable(),
  /** When the grant was created (ISO 8601). */
  createdAt: z.string(),
});
export type GrantResponse = z.infer<typeof GrantResponse>;
