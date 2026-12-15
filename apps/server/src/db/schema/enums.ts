/**
 * Postgres enum types. Values come from `@family-ai/shared` so the database,
 * API validation and UI always agree on them.
 */
import { pgEnum } from "drizzle-orm/pg-core";
import {
  AGENT_MODES,
  AGENT_TURN_STATUSES,
  APPROVAL_KINDS,
  APPROVAL_STATUSES,
  ATTACHMENT_KINDS,
  ATTACHMENT_MODERATION_STATUSES,
  ATTACHMENT_SOURCES,
  CONVERSATION_KINDS,
  FACT_SOURCES,
  HANDLE_OWNER_KINDS,
  INTEGRATION_KINDS,
  MENTIONED_KINDS,
  MESSAGE_STATUSES,
  MODERATION_ACTIONS,
  MODERATION_STAGES,
  POLICY_GRANT_KINDS,
  REACTION_KINDS,
  ROLES,
  SENDER_KINDS,
  TOOL_CALL_STATUSES,
  USER_STATUSES,
} from "@family-ai/shared";

export const roleEnum = pgEnum("role", ROLES);
export const userStatusEnum = pgEnum("user_status", USER_STATUSES);
export const handleOwnerKindEnum = pgEnum("handle_owner_kind", HANDLE_OWNER_KINDS);
export const conversationKindEnum = pgEnum("conversation_kind", CONVERSATION_KINDS);
export const agentModeEnum = pgEnum("agent_mode", AGENT_MODES);
export const senderKindEnum = pgEnum("sender_kind", SENDER_KINDS);
export const messageStatusEnum = pgEnum("message_status", MESSAGE_STATUSES);
export const mentionedKindEnum = pgEnum("mentioned_kind", MENTIONED_KINDS);
export const reactionKindEnum = pgEnum("reaction_kind", REACTION_KINDS);
export const attachmentKindEnum = pgEnum("attachment_kind", ATTACHMENT_KINDS);
export const attachmentSourceEnum = pgEnum("attachment_source", ATTACHMENT_SOURCES);
export const attachmentModerationStatusEnum = pgEnum(
  "attachment_moderation_status",
  ATTACHMENT_MODERATION_STATUSES,
);
export const agentTurnStatusEnum = pgEnum("agent_turn_status", AGENT_TURN_STATUSES);
export const toolCallStatusEnum = pgEnum("tool_call_status", TOOL_CALL_STATUSES);
export const moderationStageEnum = pgEnum("moderation_stage", MODERATION_STAGES);
export const moderationActionEnum = pgEnum("moderation_action", MODERATION_ACTIONS);
export const policyGrantKindEnum = pgEnum("policy_grant_kind", POLICY_GRANT_KINDS);
export const factSourceEnum = pgEnum("fact_source", FACT_SOURCES);
export const approvalKindEnum = pgEnum("approval_kind", APPROVAL_KINDS);
export const approvalStatusEnum = pgEnum("approval_status", APPROVAL_STATUSES);
export const integrationKindEnum = pgEnum("integration_kind", INTEGRATION_KINDS);
