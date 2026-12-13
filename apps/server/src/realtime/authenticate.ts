/**
 * Identifies the member behind a WebSocket upgrade request (or re-checks a
 * long-lived socket), using the same rule as the HTTP `requireMember`
 * middleware in `src/routes/context.ts`: a valid better-auth session AND an
 * active member row, read fresh from the database.
 */
import { eq } from "drizzle-orm";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { users } from "../db/schema/index.ts";

/** The identity a socket is bound to. */
export type SocketMember = {
  /** Member (user) id. */
  id: string;
  /** Family of the member. */
  familyId: string;
};

/** Looks up the signed-in, active member for a set of request headers. */
export type AuthenticateHeaders = (headers: Headers) => Promise<SocketMember | null>;

/**
 * Builds the authenticator used by the WebSocket server.
 *
 * Fails closed: a missing or expired session, an unknown user, a suspended
 * member, or any error while checking all return null, and the socket is
 * refused (or closed, when re-checking).
 *
 * @param auth better-auth instance that validates the session cookie.
 * @param db Database to read the member's current status from.
 */
export function createHeaderAuthenticator(auth: Auth, db: Database): AuthenticateHeaders {
  return async (headers) => {
    try {
      const session = await auth.api.getSession({ headers });
      if (!session) return null;
      const [member] = await db
        .select({ id: users.id, familyId: users.familyId, status: users.status })
        .from(users)
        .where(eq(users.id, session.user.id))
        .limit(1);
      // Suspended members lose realtime access immediately, as with HTTP.
      if (!member || member.status !== "active") return null;
      return { id: member.id, familyId: member.familyId };
    } catch (error) {
      console.error("WebSocket authentication failed.", error);
      return null;
    }
  };
}
