/**
 * Device links: one-time links that sign an existing member in on another
 * device so it can save its own passkey (PLAN.md §9.1). Shared by the server
 * routes and the web app.
 *
 * - `POST /api/device-links`: make a link for yourself (any member).
 * - `POST /api/device-links/members/:userId`: an admin makes one for a teen or kid.
 * - `GET /api/device-links/members/:userId`: parents see a member's recent links.
 * - `GET /api/device-links/:token`: preview, shown on the new device.
 * - `POST /api/auth/device-link/redeem`: use the link; signs the device in.
 */
import { z } from "zod";
import { ROLES } from "./enums.ts";

/** Minutes a device link works for. Short: it is a bearer sign-in credential. */
export const DEVICE_LINK_TTL_MINUTES = 15;

/** Response of the two create routes: the link to open on the new device. */
export const DeviceLinkResponse = z.object({
  /** Full link to open on the new device. Contains the only copy of the secret token. */
  url: z.string(),
  /** When the link stops working (ISO 8601). */
  expiresAt: z.string(),
});
export type DeviceLinkResponse = z.infer<typeof DeviceLinkResponse>;

/** Response of `GET /api/device-links/:token`: what the new device shows before signing in. */
export const DeviceLinkPreview = z.object({
  /** Name of the member's family. */
  familyName: z.string(),
  /** Display name of the member the link signs in as. */
  displayName: z.string(),
  /** Handle of the member the link signs in as. */
  handle: z.string(),
  /** That member's role (the page words things for kids differently). */
  role: z.enum(ROLES),
  /** Display name of the admin who made the link for them, or null when they made it themselves. */
  madeBy: z.string().nullable(),
  /** When the link stops working (ISO 8601). */
  expiresAt: z.string(),
});
export type DeviceLinkPreview = z.infer<typeof DeviceLinkPreview>;

/** Body of `POST /api/auth/device-link/redeem`. */
export const RedeemDeviceLinkRequest = z.object({
  /** The secret token from the link. */
  token: z.string().min(1).max(200),
});
export type RedeemDeviceLinkRequest = z.infer<typeof RedeemDeviceLinkRequest>;

/** Where a device link is in its life. */
export const DEVICE_LINK_STATES = ["open", "used", "expired", "replaced"] as const;
export type DeviceLinkState = (typeof DEVICE_LINK_STATES)[number];

/** One entry of `GET /api/device-links/members/:userId` (newest first). */
export const DeviceLinkHistoryItem = z.object({
  /** Link id. */
  id: z.string(),
  /** Display name of who made the link (the member, or an admin), or null if they were deleted. */
  madeBy: z.string().nullable(),
  /** Whether the member made it for themselves. */
  madeBySelf: z.boolean(),
  /** `open` (still usable), `used`, `expired` or `replaced` (a newer link cancelled it). */
  state: z.enum(DEVICE_LINK_STATES),
  /** When it was made (ISO 8601). */
  createdAt: z.string(),
  /** When a device signed in with it (ISO 8601), or null if never. */
  usedAt: z.string().nullable(),
});
export type DeviceLinkHistoryItem = z.infer<typeof DeviceLinkHistoryItem>;

/** Response of `GET /api/device-links/members/:userId`. */
export const DeviceLinkHistoryResponse = z.object({
  /** The member's most recent links, newest first. */
  links: z.array(DeviceLinkHistoryItem),
});
export type DeviceLinkHistoryResponse = z.infer<typeof DeviceLinkHistoryResponse>;
