/**
 * Family facts: parent-managed knowledge the agent may use, each fact with its
 * own audience (PLAN.md §5 visibility rule, §8 step 6).
 *
 * Only parents manage facts. Every read and write is scoped by `family_id`,
 * and audiences may only name members of the same family, so a fact can
 * never be addressed to (or leak into) another family.
 */
import { FACT_MAX_LENGTH, MAX_FACTS_PER_FAMILY, type FactInput, type FactView } from "@family-ai/shared";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { familyFacts, users } from "../db/schema/index.ts";

/** Why a fact operation failed, as a code the route turns into an HTTP status. */
export type FactErrorCode =
  /** The fact doesn't exist in this family. */
  | "not_found"
  /** The audience names someone who isn't in the family. */
  | "invalid_audience"
  /** The family already has {@link MAX_FACTS_PER_FAMILY} facts. */
  | "too_many_facts";

/** An expected, user-facing failure. */
export class FactError extends Error {
  /** Machine-readable reason. */
  readonly code: FactErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Explanation safe to show to the parent.
   */
  constructor(code: FactErrorCode, message: string) {
    super(message);
    this.name = "FactError";
    this.code = code;
  }
}

/** Converts a row into the API shape. */
function toView(row: typeof familyFacts.$inferSelect): FactView {
  return {
    id: row.id,
    content: row.content,
    category: row.category,
    audience: row.audience,
    source: row.source,
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Lists every fact in the family, grouped by category. For the parents' editor only. */
export async function listFacts(db: Database, familyId: string): Promise<FactView[]> {
  const rows = await db
    .select()
    .from(familyFacts)
    .where(eq(familyFacts.familyId, familyId))
    .orderBy(asc(familyFacts.category), asc(familyFacts.id));
  return rows.map(toView);
}

/**
 * Checks that every audience id is a member of `familyId`. Without this, a
 * parent could address a fact to a user id from another family.
 *
 * @throws FactError `invalid_audience`.
 */
async function assertAudienceInFamily(db: Database, familyId: string, audience: string[]): Promise<string[]> {
  const unique = [...new Set(audience.map((id) => id.toLowerCase()))];
  const [row] = await db
    .select({ n: count() })
    .from(users)
    .where(and(eq(users.familyId, familyId), inArray(users.id, unique)));
  if ((row?.n ?? 0) !== unique.length) {
    throw new FactError("invalid_audience", "Everyone in the audience must be a member of this family.");
  }
  return unique;
}

/**
 * Creates a fact.
 *
 * @throws FactError `invalid_audience` or `too_many_facts`.
 */
export async function createFact(
  db: Database,
  input: FactInput & { familyId: string; createdBy: string },
): Promise<FactView> {
  const audience = await assertAudienceInFamily(db, input.familyId, input.audience);
  const [existing] = await db.select({ n: count() }).from(familyFacts).where(eq(familyFacts.familyId, input.familyId));
  if ((existing?.n ?? 0) >= MAX_FACTS_PER_FAMILY) {
    throw new FactError("too_many_facts", `A family can store up to ${MAX_FACTS_PER_FAMILY} facts.`);
  }
  const [row] = await db
    .insert(familyFacts)
    .values({
      familyId: input.familyId,
      content: input.content.slice(0, FACT_MAX_LENGTH),
      category: input.category,
      audience,
      source: "parent",
      createdBy: input.createdBy,
    })
    .returning();
  if (!row) throw new Error("Fact insert returned no row.");
  return toView(row);
}

/**
 * Replaces a fact's content, category and audience.
 *
 * @throws FactError `not_found` (including another family's fact) or `invalid_audience`.
 */
export async function updateFact(
  db: Database,
  input: FactInput & { familyId: string; factId: string },
): Promise<FactView> {
  const audience = await assertAudienceInFamily(db, input.familyId, input.audience);
  const [row] = await db
    .update(familyFacts)
    .set({ content: input.content, category: input.category, audience, updatedAt: sql`now()` })
    .where(and(eq(familyFacts.id, input.factId), eq(familyFacts.familyId, input.familyId)))
    .returning();
  if (!row) throw new FactError("not_found", "That fact doesn't exist.");
  return toView(row);
}

/**
 * Deletes a fact.
 *
 * @throws FactError `not_found` (including another family's fact).
 */
export async function deleteFact(db: Database, input: { familyId: string; factId: string }): Promise<void> {
  const deleted = await db
    .delete(familyFacts)
    .where(and(eq(familyFacts.id, input.factId), eq(familyFacts.familyId, input.familyId)))
    .returning({ id: familyFacts.id });
  if (deleted.length === 0) throw new FactError("not_found", "That fact doesn't exist.");
}
