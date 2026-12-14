/**
 * `pnpm bootstrap`: one-time setup of a new install. Creates the family and
 * its agent, then prints an invite link for the first parent, who becomes the
 * family admin. Everyone else is invited from inside the app.
 *
 * Usage:
 *   pnpm --filter @family-ai/server bootstrap -- \
 *     --family "The Smiths" --timezone America/Los_Angeles \
 *     --handle alex --name "Alex" [--agent-handle sage --agent-name "Sage"]
 *
 * Running it again before anyone has joined issues a fresh admin invite
 * (e.g. if the first one expired). Once a member exists it refuses.
 */
import { parseArgs } from "node:util";
import { DisplayNameSchema, HandleSchema, MAX_INVITE_TTL_HOURS } from "@family-ai/shared";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { loadConfig } from "../config.ts";
import { createDatabase, type Database } from "../db/client.ts";
import { runMigrations } from "../db/migrate.ts";
import { agents, families, familyHandles, invites, users } from "../db/schema/index.ts";
import { createInvite } from "../invites/service.ts";
import { inviteUrl } from "../routes/invites.ts";

/** Lifetime of the bootstrap invite, in hours. */
const BOOTSTRAP_INVITE_TTL_HOURS = Math.min(48, MAX_INVITE_TTL_HOURS);

/**
 * Command-line arguments. pnpm 12 passes a `--` separator through to the
 * script (`pnpm bootstrap -- --family ...`), so a leading one is dropped.
 */
const cliArgs = process.argv.slice(2);
if (cliArgs[0] === "--") cliArgs.shift();

const { values } = parseArgs({
  args: cliArgs,
  options: {
    family: { type: "string" },
    timezone: { type: "string" },
    handle: { type: "string" },
    name: { type: "string" },
    "agent-handle": { type: "string", default: "sage" },
    "agent-name": { type: "string", default: "Sage" },
  },
});

/** Exits with a message if `value` is missing. */
function required(value: string | undefined, flag: string): string {
  if (!value) {
    console.error(`Missing --${flag}. See the usage notes at the top of src/cli/bootstrap.ts.`);
    process.exit(1);
  }
  return value;
}

/** Whether `zone` is an IANA time zone Node recognizes. */
function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the install's family, creating it (with its agent) if none exists.
 * The MVP supports exactly one family per install.
 */
async function ensureFamily(db: Database): Promise<{ id: string; created: boolean }> {
  const [existing] = await db.select({ id: families.id }).from(families).limit(1);
  if (existing) return { id: existing.id, created: false };

  const familyName = DisplayNameSchema.parse(required(values.family, "family"));
  const timezone = required(values.timezone, "timezone");
  if (!isValidTimeZone(timezone)) {
    console.error(`Unknown time zone "${timezone}". Use an IANA name such as America/Los_Angeles.`);
    process.exit(1);
  }
  const agentHandle = HandleSchema.parse(values["agent-handle"]);
  const agentName = DisplayNameSchema.parse(values["agent-name"]);

  // Family, agent and the agent's handle are created together or not at all.
  return db.transaction(async (tx) => {
    const [family] = await tx.insert(families).values({ name: familyName, timezone }).returning();
    if (!family) throw new Error("Family insert returned no row.");

    const [agent] = await tx
      .insert(agents)
      .values({ familyId: family.id, handle: agentHandle, name: agentName })
      .returning();
    if (!agent) throw new Error("Agent insert returned no row.");

    await tx.insert(familyHandles).values({
      familyId: family.id,
      handle: agentHandle,
      ownerKind: "agent",
      ownerId: agent.id,
    });
    return { id: family.id, created: true };
  });
}

const config = loadConfig();
const { db, pool } = createDatabase(config.DATABASE_URL);
try {
  await runMigrations(db);
  const family = await ensureFamily(db);

  // Only the very first member may be invited from the command line.
  const [memberCount] = await db
    .select({ n: count() })
    .from(users)
    .where(eq(users.familyId, family.id));
  if ((memberCount?.n ?? 0) > 0) {
    console.error("This family already has members. Invite new people from the app.");
    process.exit(1);
  }

  // With no members yet, any open invite is an earlier bootstrap link. Expire
  // it so only the newest admin link works (and its handle is free again).
  await db
    .update(invites)
    .set({ expiresAt: sql`now()` })
    .where(and(eq(invites.familyId, family.id), isNull(invites.usedAt)));

  const { token, expiresAt } = await createInvite(db, {
    familyId: family.id,
    createdBy: null,
    role: "parent",
    handle: HandleSchema.parse(required(values.handle, "handle")),
    displayName: DisplayNameSchema.parse(required(values.name, "name")),
    ttlHours: BOOTSTRAP_INVITE_TTL_HOURS,
    grantsAdmin: true,
  });

  console.info(family.created ? "Family created." : "Family already exists; issuing a new admin invite.");
  console.info(`\nOpen this link to join as the family admin (expires ${expiresAt.toISOString()}):\n`);
  console.info(`  ${inviteUrl(config, token)}\n`);
} finally {
  await pool.end();
}
