/**
 * Integration settings contracts (PLAN.md §5 `integrations`): what an admin
 * parent sends to set up the family calendar, and what the server reports
 * back. Secrets go in, never out: responses never contain the password.
 *
 * Routes (admin parents only):
 * - `GET /api/integrations/caldav`: {@link CalDavStatus}.
 * - `POST /api/integrations/caldav/test`: {@link CalDavConnectRequest} →
 *   {@link CalDavTestResponse} (connects and lists the account's calendars).
 * - `PUT /api/integrations/caldav`: {@link CalDavSaveRequest} → {@link CalDavStatus}.
 * - `DELETE /api/integrations/caldav`: removes it.
 */
import { z } from "zod";

/** iCloud's CalDAV server, the default for the family calendar (PLAN.md §1: the family uses iPhones). */
export const ICLOUD_CALDAV_URL = "https://caldav.icloud.com";

/** An https URL; CalDAV credentials must never travel in plain text. */
const HttpsUrl = z.url({ protocol: /^https$/ }).max(1000);

/** Credentials for a CalDAV account. */
export const CalDavConnectRequest = z.object({
  /** CalDAV server root, e.g. "https://caldav.icloud.com". Must be https. */
  serverUrl: HttpsUrl.default(ICLOUD_CALDAV_URL),
  /** Account user name; for iCloud, the Apple Account email. */
  username: z.string().trim().min(1).max(320),
  /**
   * Account password. For iCloud this must be an app-specific password
   * (appleid.apple.com → Sign-In and Security → App-Specific Passwords),
   * never the Apple Account password. Stored encrypted; never sent back.
   */
  password: z.string().min(1).max(200),
});
export type CalDavConnectRequest = z.infer<typeof CalDavConnectRequest>;

/** Body of `PUT /api/integrations/caldav`: credentials plus the calendar to use. */
export const CalDavSaveRequest = CalDavConnectRequest.extend({
  /** URL of the family calendar, as listed by the test route. Must be one of the account's calendars. */
  calendarUrl: HttpsUrl,
});
export type CalDavSaveRequest = z.infer<typeof CalDavSaveRequest>;

/** One calendar in a CalDAV account. */
export const CalDavCalendar = z.object({
  /** Calendar collection URL (what `calendarUrl` must be set to). */
  url: z.string(),
  /** Display name, e.g. "Family". */
  name: z.string(),
});
export type CalDavCalendar = z.infer<typeof CalDavCalendar>;

/** Response of `POST /api/integrations/caldav/test`. */
export const CalDavTestResponse = z.object({
  /** The account's calendars that hold events. */
  calendars: z.array(CalDavCalendar),
});
export type CalDavTestResponse = z.infer<typeof CalDavTestResponse>;

/** Response of `GET`/`PUT /api/integrations/caldav`. */
export const CalDavStatus = z.object({
  /** Whether a calendar is set up and readable with the server's key. */
  configured: z.boolean(),
  /**
   * False when the server has no `INTEGRATIONS_ENCRYPTION_KEY`, so no
   * integration can be stored or used; the settings page explains this.
   */
  available: z.boolean(),
  /** CalDAV server, when configured. */
  serverUrl: z.string().nullable(),
  /** Account user name, when configured. */
  username: z.string().nullable(),
  /** The family calendar's URL, when configured. */
  calendarUrl: z.string().nullable(),
});
export type CalDavStatus = z.infer<typeof CalDavStatus>;
