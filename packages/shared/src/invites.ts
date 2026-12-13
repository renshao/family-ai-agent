/**
 * Request and response shapes for invite-only signup.
 *
 * Flow: an admin parent creates an invite (choosing the new member's role,
 * handle and display name, since parents set kids' handles), shares the link,
 * and the invitee accepts it on their own device. Accepting creates the
 * account and a session, and the device then registers a passkey.
 */
import { z } from "zod";
import { ROLES } from "./enums.ts";
import { HandleSchema } from "./handles.ts";

/** Default invite lifetime when the inviter does not choose one, in hours. */
export const DEFAULT_INVITE_TTL_HOURS = 72;

/** Longest an invite may stay valid, in hours (14 days). Limits exposure of a leaked link. */
export const MAX_INVITE_TTL_HOURS = 14 * 24;

/** A display name as shown in chat: trimmed, 1–50 characters. */
export const DisplayNameSchema = z.string().trim().min(1).max(50);

/** Body of `POST /api/invites`: an admin parent invites a new family member. */
export const CreateInviteRequest = z.object({
  /** Role the new member will have. Determines their default policy and hard floors. */
  role: z.enum(ROLES),
  /** Handle reserved for the new member; checked for availability when the invite is created. */
  handle: HandleSchema,
  /** Name shown in chat for the new member. */
  displayName: DisplayNameSchema,
  /** How long the invite link stays valid, in hours. */
  ttlHours: z.number().int().min(1).max(MAX_INVITE_TTL_HOURS).default(DEFAULT_INVITE_TTL_HOURS),
});
export type CreateInviteRequest = z.infer<typeof CreateInviteRequest>;

/** Response of `POST /api/invites`. */
export const CreateInviteResponse = z.object({
  /** Full link to send to the invitee. Contains the only copy of the secret token. */
  inviteUrl: z.string(),
  /** When the link stops working (ISO 8601). */
  expiresAt: z.string(),
});
export type CreateInviteResponse = z.infer<typeof CreateInviteResponse>;

/** Response of `GET /api/invites/:token`: what the invitee sees before accepting. */
export const InvitePreview = z.object({
  /** Name of the family being joined. */
  familyName: z.string(),
  /** Role the invitee will have. */
  role: z.enum(ROLES),
  /** Handle chosen by the inviter. */
  handle: z.string(),
  /** Display name chosen by the inviter. */
  displayName: z.string(),
  /** Whether accepting requires an email address (parents only, for magic-link sign-in). */
  needsEmail: z.boolean(),
});
export type InvitePreview = z.infer<typeof InvitePreview>;

/** Body of `POST /api/auth/invite/accept`. */
export const AcceptInviteRequest = z.object({
  /** The secret token from the invite link. */
  token: z.string().min(1).max(200),
  /** Invitee's email. Required for parents, ignored for teens and kids. */
  email: z.email().max(254).optional(),
});
export type AcceptInviteRequest = z.infer<typeof AcceptInviteRequest>;

/** Response of `GET /api/me`: the signed-in member. */
export const MeResponse = z.object({
  /** User id (UUIDv7). */
  id: z.string(),
  /** Family the user belongs to. */
  familyId: z.string(),
  /** Display name of that family. */
  familyName: z.string(),
  /** The user's @handle within the family. */
  handle: z.string(),
  /** Name shown in chat. */
  displayName: z.string(),
  /** Family role. */
  role: z.enum(ROLES),
  /** Whether the user can manage the family (invites, settings). Only parents can be admins. */
  isAdmin: z.boolean(),
});
export type MeResponse = z.infer<typeof MeResponse>;
