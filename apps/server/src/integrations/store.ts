/**
 * Reading and writing a family's integration settings (`integrations` rows).
 *
 * Settings are JSON, sealed with the {@link SecretBox} before they touch the
 * database and opened only in memory when a tool or route needs them. Each
 * sealed value is bound to `<kind>:<familyId>`, so a row copied into another
 * family (or kind) cannot be opened.
 *
 * One row per family and kind: saving replaces the previous settings.
 * Family scoping: every query filters by `family_id`.
 */
import type { IntegrationKind } from "@family-ai/shared";
import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { families, integrations } from "../db/schema/index.ts";
import type { SecretBox } from "./secret-box.ts";

/** The binding a sealed value carries: which kind of integration, for which family. */
function sealContext(kind: IntegrationKind, familyId: string): string {
  return `${kind}:${familyId}`;
}

/**
 * Stores (or replaces) a family's settings for one kind of integration.
 *
 * The family row is locked for the transaction, so two admins saving at once
 * can't leave two rows behind.
 *
 * @param settings JSON-serializable settings, secrets included; sealed before storing.
 */
export async function saveIntegration(
  db: DbOrTx,
  box: SecretBox,
  input: { familyId: string; kind: IntegrationKind; settings: unknown },
): Promise<void> {
  const sealed = box.seal(JSON.stringify(input.settings), sealContext(input.kind, input.familyId));
  await db.transaction(async (tx) => {
    await tx.select({ id: families.id }).from(families).where(eq(families.id, input.familyId)).for("update");
    await tx
      .delete(integrations)
      .where(and(eq(integrations.familyId, input.familyId), eq(integrations.kind, input.kind)));
    await tx.insert(integrations).values({
      familyId: input.familyId,
      kind: input.kind,
      configEncrypted: sealed,
      updatedAt: sql`now()`,
    });
  });
}

/**
 * Loads and opens a family's settings for one kind.
 *
 * @returns The settings JSON, or null when none are stored.
 * @throws SecretBoxError when the stored value doesn't open (e.g. the key changed).
 */
export async function loadIntegration(
  db: DbOrTx,
  box: SecretBox,
  input: { familyId: string; kind: IntegrationKind },
): Promise<unknown> {
  const [row] = await db
    .select({ configEncrypted: integrations.configEncrypted })
    .from(integrations)
    .where(and(eq(integrations.familyId, input.familyId), eq(integrations.kind, input.kind)))
    .limit(1);
  if (!row) return null;
  return JSON.parse(box.open(row.configEncrypted, sealContext(input.kind, input.familyId))) as unknown;
}

/**
 * Removes a family's settings for one kind.
 *
 * @returns Whether anything was removed.
 */
export async function removeIntegration(
  db: DbOrTx,
  input: { familyId: string; kind: IntegrationKind },
): Promise<boolean> {
  const removed = await db
    .delete(integrations)
    .where(and(eq(integrations.familyId, input.familyId), eq(integrations.kind, input.kind)))
    .returning({ id: integrations.id });
  return removed.length > 0;
}
