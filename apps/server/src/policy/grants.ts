/**
 * Policy grants (PLAN.md §6.2): temporary, parent-approved loosening of a
 * member's ACCESS limits, e.g. 10 extra turns today or 30 more minutes before
 * quiet hours.
 *
 * Grants only ever touch access limits (quiet hours start, daily turn limit).
 * They never change the member's stored policy, content rules, tools or the
 * hidden daily cost cap, and they cannot touch any hard floor: a grant is a
 * number of turns or minutes, nothing more.
 */
import {
  MAX_GRANT_DAYS,
  MAX_GRANT_EXTRA_MINUTES,
  MAX_GRANT_EXTRA_TURNS,
  type PolicyGrantKind,
} from "@family-ai/shared";
import { and, eq, gt, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { policyGrants, users } from "../db/schema/index.ts";
import { PolicyError } from "./errors.ts";

/** A stored grant row. */
export type Grant = typeof policyGrants.$inferSelect;

/** Milliseconds in a day, for the maximum grant lifetime. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Input for {@link createGrant}. */
export type CreateGrantInput = {
  /** Family scope; the member must belong to it. */
  familyId: string;
  /** Member who receives the grant. */
  userId: string;
  /** `extra_turns` or `extra_time`. */
  kind: PolicyGrantKind;
  /** Turns (`extra_turns`) or minutes (`extra_time`); a positive integer within the kind's maximum. */
  amount: number;
  /** When the grant stops applying; must be in the future and within {@link MAX_GRANT_DAYS}. */
  expiresAt: Date;
  /** The approval request that led to this grant, if any. */
  approvalId?: string | null;
  /** Current time, for validating `expiresAt` (injectable for tests). */
  now?: Date;
};

/**
 * Creates a grant for a member of the family. Callers must already have
 * checked that the actor may grant (a family admin, or an approved request).
 *
 * @returns The stored grant.
 * @throws PolicyError `member_not_found` if the member is not in the family,
 *   `invalid_grant` if the amount or expiry is out of bounds.
 */
export async function createGrant(db: DbOrTx, input: CreateGrantInput): Promise<Grant> {
  const now = input.now ?? new Date();
  const maxAmount = input.kind === "extra_turns" ? MAX_GRANT_EXTRA_TURNS : MAX_GRANT_EXTRA_MINUTES;
  if (!Number.isInteger(input.amount) || input.amount <= 0 || input.amount > maxAmount) {
    throw new PolicyError("invalid_grant", `The amount must be a whole number from 1 to ${maxAmount}.`, [
      { path: ["amount"], message: `From 1 to ${maxAmount}.` },
    ]);
  }
  if (input.expiresAt.getTime() <= now.getTime() || input.expiresAt.getTime() > now.getTime() + MAX_GRANT_DAYS * DAY_MS) {
    throw new PolicyError("invalid_grant", `The grant must expire within the next ${MAX_GRANT_DAYS} days.`, [
      { path: ["expiresAt"], message: `In the future, within ${MAX_GRANT_DAYS} days.` },
    ]);
  }

  // Family scoping: never grant to someone outside the caller's family.
  const [member] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, input.userId), eq(users.familyId, input.familyId)))
    .limit(1);
  if (!member) throw new PolicyError("member_not_found", "No such member in this family.");

  const [grant] = await db
    .insert(policyGrants)
    .values({
      familyId: input.familyId,
      userId: input.userId,
      kind: input.kind,
      amount: input.amount,
      expiresAt: input.expiresAt,
      approvalId: input.approvalId ?? null,
    })
    .returning();
  if (!grant) throw new Error("Grant insert returned no row.");
  return grant;
}

/** What a member's active grants add up to. */
export type GrantTotals = {
  /** Extra agent turns on top of the daily limit. */
  extraTurns: number;
  /** Minutes by which quiet hours start later. */
  extraMinutes: number;
};

/**
 * Sums a member's grants that are active at `now` (expiry strictly after
 * `now`). Expired grants are ignored; they stay in the table for the audit trail.
 */
export async function activeGrantTotals(
  db: DbOrTx,
  input: { familyId: string; userId: string; now: Date },
): Promise<GrantTotals> {
  const rows = await db
    .select({ kind: policyGrants.kind, total: sql<string>`sum(${policyGrants.amount})` })
    .from(policyGrants)
    .where(
      and(
        eq(policyGrants.familyId, input.familyId),
        eq(policyGrants.userId, input.userId),
        gt(policyGrants.expiresAt, input.now),
      ),
    )
    .groupBy(policyGrants.kind);

  const totals: GrantTotals = { extraTurns: 0, extraMinutes: 0 };
  for (const row of rows) {
    if (row.kind === "extra_turns") totals.extraTurns = Number(row.total);
    if (row.kind === "extra_time") totals.extraMinutes = Number(row.total);
  }
  return totals;
}
