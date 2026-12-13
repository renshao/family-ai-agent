/**
 * The family agent's profile (`/api/agent`): its name, @handle and the
 * persona text parents write (PLAN.md §5 `agents`).
 *
 * The persona only shapes tone and personality. The server puts it last in
 * the system prompt, below the safety and policy rules, in a section that says
 * it can never override them; the length bound keeps it from crowding them out.
 */
import { z } from "zod";
import { HandleSchema } from "./handles.ts";

/** Longest agent name, in characters. */
export const AGENT_NAME_MAX_LENGTH = 40;

/** Longest persona text, in characters (a few short paragraphs; it goes into every prompt). */
export const PERSONA_MAX_LENGTH = 2000;

/** Response of `GET /api/agent` and `PUT /api/agent`. */
export const AgentProfile = z.object({
  /** Agent id (the id inside `<@uuid>` mention tokens). */
  id: z.string(),
  /** Name shown in chat, e.g. "Sage". */
  name: z.string(),
  /** The agent's @handle, unique in the family across members and the agent. */
  handle: z.string(),
  /** Parent-written personality notes; empty for none. */
  personaPrompt: z.string(),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

/** Body of `PUT /api/agent` (admin parents only). The whole profile, not a patch. */
export const UpdateAgentProfileRequest = z
  .object({
    /** New display name. */
    name: z.string().trim().min(1).max(AGENT_NAME_MAX_LENGTH),
    /** New @handle (format rules from `HandleSchema`; must be free in the family). */
    handle: HandleSchema,
    /** New persona text; empty clears it. */
    personaPrompt: z.string().trim().max(PERSONA_MAX_LENGTH),
  })
  .strict();
export type UpdateAgentProfileRequest = z.infer<typeof UpdateAgentProfileRequest>;
