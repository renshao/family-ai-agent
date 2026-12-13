/**
 * The family directory: every member and the family's agent, used to show
 * names, resolve @mentions and validate group members. Always scoped to one
 * family, so nobody can see or mention anyone outside their own family.
 */
import type { DirectoryEntry } from "@family-ai/shared";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { agents, users } from "../db/schema/index.ts";

/**
 * Loads the directory of one family: all members (active and suspended, so
 * old messages still render names) and the family's agent(s).
 *
 * @param db Database or transaction.
 * @param familyId The caller's family. Never take this from client input.
 */
export async function loadDirectory(db: DbOrTx, familyId: string): Promise<DirectoryEntry[]> {
  const memberRows = await db
    .select({
      id: users.id,
      handle: users.handle,
      displayName: users.displayName,
      role: users.role,
      avatarUrl: users.avatarUrl,
      status: users.status,
    })
    .from(users)
    .where(eq(users.familyId, familyId));
  const agentRows = await db
    .select({ id: agents.id, handle: agents.handle, name: agents.name, avatarUrl: agents.avatarUrl })
    .from(agents)
    .where(eq(agents.familyId, familyId));

  return [
    ...memberRows.map(
      (u): DirectoryEntry => ({
        kind: "user",
        id: u.id,
        handle: u.handle,
        displayName: u.displayName,
        role: u.role,
        avatarUrl: u.avatarUrl,
        active: u.status === "active",
      }),
    ),
    ...agentRows.map(
      (a): DirectoryEntry => ({
        kind: "agent",
        id: a.id,
        handle: a.handle,
        displayName: a.name,
        role: null,
        avatarUrl: a.avatarUrl,
        active: true,
      }),
    ),
  ];
}
