/**
 * The family's stored CalDAV settings (`integrations` kind `caldav`), and
 * the ready-to-use calendar built from them.
 */
import { CalDavSaveRequest } from "@family-ai/shared";
import type { DbOrTx } from "../../db/client.ts";
import type { SecretBox } from "../secret-box.ts";
import { loadIntegration } from "../store.ts";
import type { CalendarClient, CalendarClientFactory } from "./client.ts";

/** Stored CalDAV settings: credentials plus the chosen calendar (same shape as the save request). */
export const StoredCalDavSettings = CalDavSaveRequest;
export type StoredCalDavSettings = CalDavSaveRequest;

/** A family calendar ready to use. */
export type FamilyCalendar = {
  /** Client logged in with the family's credentials. */
  client: CalendarClient;
  /** The family calendar's URL. */
  calendarUrl: string;
};

/**
 * Loads the family's CalDAV settings.
 *
 * @returns The settings, or null when none are stored, they don't open with
 *   this key (e.g. the key changed), or they no longer match the schema.
 *   Callers treat null as "no calendar set up".
 */
export async function loadCalDavSettings(
  db: DbOrTx,
  box: SecretBox,
  familyId: string,
): Promise<StoredCalDavSettings | null> {
  let raw: unknown;
  try {
    raw = await loadIntegration(db, box, { familyId, kind: "caldav" });
  } catch (error) {
    console.error(`[calendar] stored CalDAV settings for family ${familyId} could not be opened`, error);
    return null;
  }
  if (raw === null) return null;
  const parsed = StoredCalDavSettings.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * The family's calendar, or null when it isn't set up (or integrations are
 * unavailable because the server has no encryption key).
 */
export async function loadFamilyCalendar(
  db: DbOrTx,
  deps: { secretBox: SecretBox | null; calendarClients: CalendarClientFactory },
  familyId: string,
): Promise<FamilyCalendar | null> {
  if (!deps.secretBox) return null;
  const settings = await loadCalDavSettings(db, deps.secretBox, familyId);
  if (!settings) return null;
  return {
    client: deps.calendarClients({
      serverUrl: settings.serverUrl,
      username: settings.username,
      password: settings.password,
    }),
    calendarUrl: settings.calendarUrl,
  };
}
