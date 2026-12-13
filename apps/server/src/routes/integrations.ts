/**
 * Integration settings routes, for admin parents only (PLAN.md §5
 * `integrations`). Today: the family calendar over CalDAV.
 *
 * - `GET /api/integrations/caldav`: whether it is set up (no secrets).
 * - `POST /api/integrations/caldav/test`: connect with the given credentials
 *   and list the account's calendars, so the admin can pick one.
 * - `PUT /api/integrations/caldav`: connect again, check the chosen calendar
 *   is one of the account's, then store the settings encrypted.
 * - `DELETE /api/integrations/caldav`: forget the settings.
 *
 * Teens, kids and non-admin parents get 403: the settings hold the family's
 * calendar password, and changing them changes what the agent can write.
 * Responses never include the password.
 */
import { CalDavConnectRequest, CalDavSaveRequest, type CalDavStatus } from "@family-ai/shared";
import { Hono, type Context } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/client.ts";
import { loadCalDavSettings } from "../integrations/caldav/settings.ts";
import { removeIntegration, saveIntegration } from "../integrations/store.ts";
import { describeError } from "../moderation/index.ts";
import type { ToolServices } from "../tools/services.ts";
import { requireAdmin, requireMember, type AppEnv } from "./context.ts";

/** Compares calendar URLs ignoring a trailing slash, which servers add or drop freely. */
function sameUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** Builds the integration routes, mounted at `/api/integrations`. */
export function integrationRoutes(deps: { db: Database; auth: Auth; tools: ToolServices }) {
  const { db, auth, tools } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db), requireAdmin);

  /** The family's CalDAV status, without secrets. */
  async function status(familyId: string): Promise<CalDavStatus> {
    const settings = tools.secretBox ? await loadCalDavSettings(db, tools.secretBox, familyId) : null;
    return {
      configured: settings !== null,
      available: tools.secretBox !== null,
      serverUrl: settings?.serverUrl ?? null,
      username: settings?.username ?? null,
      calendarUrl: settings?.calendarUrl ?? null,
    };
  }

  /** Lists calendars with the given credentials, or answers 400 when the server can't be used. */
  async function listCalendars(c: Context<AppEnv>, credentials: CalDavConnectRequest) {
    try {
      return { calendars: await tools.calendarClients(credentials).listCalendars() };
    } catch (error) {
      // The cause can name the server or the HTTP status, never the password.
      console.warn("[integrations] CalDAV connection failed", describeError(error));
      return {
        response: c.json(
          {
            error: "caldav_unreachable",
            message: "Couldn't connect to the calendar. Check the server, user name and app-specific password.",
          },
          400,
        ),
      };
    }
  }

  app.get("/caldav", async (c) => c.json(await status(c.get("member").familyId)));

  app.post("/caldav/test", async (c) => {
    const parsed = CalDavConnectRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const result = await listCalendars(c, parsed.data);
    if ("response" in result) return result.response;
    return c.json({ calendars: result.calendars });
  });

  app.put("/caldav", async (c) => {
    if (!tools.secretBox) {
      return c.json(
        { error: "integrations_unavailable", message: "The server has no INTEGRATIONS_ENCRYPTION_KEY set." },
        503,
      );
    }
    const parsed = CalDavSaveRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);

    // Only a calendar the account actually lists can be saved: the server
    // will later send the family's credentials to that URL, so it must not be
    // an arbitrary address typed into the form.
    const result = await listCalendars(c, parsed.data);
    if ("response" in result) return result.response;
    const calendar = result.calendars.find((candidate) => sameUrl(candidate.url, parsed.data.calendarUrl));
    if (!calendar) {
      return c.json({ error: "unknown_calendar", message: "That calendar isn't in this account." }, 400);
    }

    const familyId = c.get("member").familyId;
    await saveIntegration(db, tools.secretBox, {
      familyId,
      kind: "caldav",
      settings: { ...parsed.data, calendarUrl: calendar.url },
    });
    return c.json(await status(familyId));
  });

  app.delete("/caldav", async (c) => {
    const familyId = c.get("member").familyId;
    await removeIntegration(db, { familyId, kind: "caldav" });
    return c.json(await status(familyId));
  });

  return app;
}
