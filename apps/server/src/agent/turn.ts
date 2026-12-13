/**
 * The agent turn (PLAN.md §7): everything that happens between a member's
 * message and the agent's reply.
 *
 *   trigger check → effective policy (merge + hard-floor clamp) → time gate →
 *   input moderation → context build → model call → output moderation →
 *   post → turn log, usage and summary job
 *
 * The model is untrusted (PLAN.md §2.1). It never decides what is allowed:
 * the time gate, both moderation checks and the hard floors all run here, in
 * the server, around it. Every exit path writes the `agent_turns` row, so
 * the audit log always shows what happened and why.
 *
 * Failure policy, in one place:
 * - Before the model runs, any error ends the turn with a friendly notice
 *   and status `error`. Nothing unchecked has been produced.
 * - Moderation failures are handled inside `moderate()`, which fails closed:
 *   `block` whenever a teen or kid is present (hard floor 3).
 * - After the model runs, any error discards the pending reply (it is marked
 *   `deleted` and never shown) and posts a notice instead.
 */
import {
  clampToHardFloors,
  mustModerateReplies,
  type EffectivePolicy,
  type ModerationStage,
  type Role,
} from "@family-ai/shared";
import { generateText, streamText, type ModelMessage } from "ai";
import { and, eq, isNull, sql } from "drizzle-orm";
import { postMessage, updateMessage } from "../chat/messages.ts";
import type { ChatServices } from "../chat/services.ts";
import type { ConversationRow, StoredMessage } from "../chat/types.ts";
import type { Database } from "../db/client.ts";
import { agents, agentTurns, conversationMembers, families, users } from "../db/schema/index.ts";
import type { JobQueue } from "../jobs/queue.ts";
import { costMicrosFromMetadata, type LlmProvider } from "../llm/provider.ts";
import {
  alertParents,
  alertReason,
  moderate,
  recordModerationEvent,
  replacementReply,
  shouldAlertParents,
  type ModerationResult,
  type ParentNotifier,
} from "../moderation/index.ts";
import { effectivePolicyForConversation, loadMemberPolicy } from "../policy/service.ts";
import { checkTimeGate, recordUsage } from "../policy/time-gate.ts";
import { buildTurnContext, familyHandleMap, renderMentions } from "./context.ts";
import { buildSystemPrompt } from "./prompt.ts";

/** Longest the chat model may take for one reply before the turn gives up, in ms. */
export const MODEL_TIMEOUT_MS = 60_000;

/**
 * Cap on generated tokens per reply. Replies are chat messages read on a
 * phone; this also bounds the cost of a runaway generation.
 */
export const MAX_OUTPUT_TOKENS = 1_200;

/**
 * Minimum gap between streamed `message.delta` events, in ms. Batching
 * deltas keeps realtime fan-out (one membership query per publish) cheap.
 */
const STREAM_FLUSH_INTERVAL_MS = 120;

/** Notices posted as `system` messages. Kept short and friendly; kids read them too. */
export const TURN_NOTICES = {
  /** The model provider isn't configured (no OPENROUTER_API_KEY). */
  notConfigured: "The assistant isn't set up yet. A parent needs to add a model provider key.",
  /** Any unexpected failure. */
  error: "Sorry, something went wrong and I couldn't answer. Please try again in a moment.",
} as const;

/** Dependencies of the agent loop. */
export type AgentDeps = {
  /** Database handle. */
  db: Database;
  /** Model provider, or null when no API key is configured (the agent then posts a notice). */
  llm: LlmProvider | null;
  /** Delivers parent alerts (distress, blocks) per hard floor 2 and oversight settings. */
  parentNotifier: ParentNotifier;
  /** Background jobs (rolling summaries), or null to skip them (tests). */
  jobs: JobQueue | null;
  /** Clock, injectable for tests of quiet hours and usage dates. */
  now?: () => Date;
};

/** How a turn ended; mirrors `agent_turns.status`. */
export type TurnOutcome = "completed" | "blocked_time" | "blocked_limit" | "blocked_input" | "blocked_output" | "error";

/** The agent loop: the `onUserMessage` hook plus a way to wait for in-flight turns. */
export type AgentRunner = {
  /** Plug into `createChatServices({ onUserMessage })`. Never throws. */
  onUserMessage(message: StoredMessage, conversation: ConversationRow, chat: ChatServices): Promise<void>;
  /** Resolves when every queued and running turn has finished (tests, graceful shutdown). */
  idle(): Promise<void>;
};

/**
 * Whether a member's message should start an agent turn:
 * any visible message in an agent DM, any in a group set to `always`, or a
 * group message that @mentions the agent.
 */
export function shouldTriggerTurn(message: StoredMessage, conversation: ConversationRow): boolean {
  if (message.senderKind !== "user" || message.status !== "visible" || !message.senderUserId) return false;
  if (conversation.archivedAt) return false;
  if (conversation.kind === "agent_dm") return true;
  if (conversation.agentMode === "always") return true;
  return message.mentions.some((mention) => mention.kind === "agent");
}

/**
 * Creates the agent loop.
 *
 * Turns are serialized per triggering member (in this process). That makes
 * "check the daily limit, then count the turn" effectively atomic for each
 * member, so firing many messages at once can't overrun a child's limit, and
 * a member's replies arrive in the order they asked. The MVP runs a single
 * server process; several processes would need a database lock instead.
 */
export function createAgentRunner(deps: AgentDeps): AgentRunner {
  const queues = new Map<string, Promise<void>>();
  const inFlight = new Set<Promise<void>>();

  return {
    async onUserMessage(message, conversation, chat) {
      if (!shouldTriggerTurn(message, conversation)) return;
      const key = message.senderUserId ?? "unknown";
      const previous = queues.get(key) ?? Promise.resolve();
      const run = previous
        .then(() => runTurn(deps, chat, message, conversation))
        .then(
          () => undefined,
          (error: unknown) => console.error("[agent] turn crashed", error),
        );
      queues.set(key, run);
      inFlight.add(run);
      void run.finally(() => {
        inFlight.delete(run);
        if (queues.get(key) === run) queues.delete(key);
      });
      await run;
    },
    async idle() {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
  };
}

/** Running totals for one turn, written to `agent_turns` and `usage_daily` at the end. */
type TurnTotals = { inputTokens: number; outputTokens: number; costMicros: number; reachedModel: boolean };

/** Facts about the conversation that every step needs. */
type TurnSetup = {
  familyId: string;
  timezone: string;
  familyName: string;
  agent: typeof agents.$inferSelect;
  members: { id: string; displayName: string; handle: string; role: Role }[];
  triggeringUser: { id: string; role: Role };
  policy: EffectivePolicy;
  turnId: string;
};

/**
 * Runs one agent turn end to end. Exported for tests; production code goes
 * through {@link createAgentRunner}.
 *
 * @returns The outcome, also stored as the turn's status.
 */
export async function runTurn(
  deps: AgentDeps,
  chat: ChatServices,
  message: StoredMessage,
  conversation: ConversationRow,
): Promise<TurnOutcome> {
  const now = deps.now?.() ?? new Date();
  const setup = await prepareTurn(deps.db, message, conversation);
  // Not a turn we can run (the agent or the member is gone): nothing to log.
  if (!setup) return "error";

  const totals: TurnTotals = { inputTokens: 0, outputTokens: 0, costMicros: 0, reachedModel: false };
  let localDate: string | null = null;
  let pendingReplyId: string | null = null;
  const post = (body: string, senderKind: "agent" | "system", status: "visible" | "pending" = "visible") =>
    postMessage(chat, {
      familyId: setup.familyId,
      conversationId: conversation.id,
      senderKind,
      turnId: setup.turnId,
      body,
      status,
    });

  try {
    // ── Step 1: time gate (access rules of the triggering member only, PLAN.md §6.2).
    // `checkTimeGate` throws on a bad time zone or database error; that falls
    // to the catch below, which ends the turn without running the model (fail closed).
    const gate = await checkTimeGate(deps.db, {
      userId: setup.triggeringUser.id,
      familyId: setup.familyId,
      timezone: setup.timezone,
      access: setup.policy.access,
      now,
    });
    localDate = gate.localDate;
    if (!gate.allowed) {
      await post(gate.message, "system");
      return await finishTurn(deps.db, setup, gate.reason === "quiet_hours" ? "blocked_time" : "blocked_limit", totals);
    }

    // ── Step 2: without a model provider the agent can't run (and moderation
    // would fail closed anyway). Say so instead of staying silent.
    if (!deps.llm) {
      await post(TURN_NOTICES.notConfigured, "system");
      return await finishTurn(deps.db, setup, "error", totals);
    }
    // The turn counts against the daily limit from here on: it reaches the
    // models (moderation at least). Counting now, before any model call,
    // means a crash later can't hand out free turns.
    await recordUsage(deps.db, {
      userId: setup.triggeringUser.id,
      familyId: setup.familyId,
      localDate,
      turns: 1,
      tokens: 0,
      costMicros: 0,
    });
    totals.reachedModel = true;
    await chat.realtime.publishToConversation(conversation.id, {
      type: "agent.typing",
      conversationId: conversation.id,
      typing: true,
    });

    // ── Step 3: input moderation. The member's message is checked against the
    // merged policy of everyone present before the model sees it.
    const handles = await familyHandleMap(deps.db, setup.familyId);
    const inputText = renderMentions(message.body, handles);
    const input = await moderateAndLog(deps, setup, totals, {
      stage: "input",
      content: inputText,
      messageId: message.id,
    });
    const inputReplacement = replacementReply(input.result, setup.policy.behavior.readingLevel, input.parentsNotified);
    if (inputReplacement !== null) {
      // Blocked or escalated (distress with a minor present, hard floor 2): the
      // model never sees the message, and a fixed reply (supportive for
      // distress, neutral otherwise) is posted instead.
      await post(inputReplacement, "agent");
      return await finishTurn(deps.db, setup, "blocked_input", totals, localDate);
    }

    // ── Step 4: build the context under the visibility rule.
    const context = await buildTurnContext(deps.db, {
      familyId: setup.familyId,
      conversationId: conversation.id,
      memberIds: setup.policy.memberIds,
      upToMessageId: message.id,
      prefixSenders: conversation.kind === "group",
    });
    const system = buildSystemPrompt({
      agentName: setup.agent.name,
      agentHandle: setup.agent.handle,
      persona: setup.agent.personaPrompt,
      familyName: setup.familyName,
      members: setup.members,
      conversationKind: conversation.kind,
      policy: setup.policy,
      facts: context.facts,
      summary: context.summary,
      now,
      timezone: setup.timezone,
    });
    const modelMessages: ModelMessage[] = context.messages.map((m) => ({ role: m.role, content: m.content }));

    // ── Step 5: the model call. The reply is saved as `pending` first, so
    // clients show a placeholder and nothing is visible until step 6.
    const pending = await post("…", "agent", "pending");
    pendingReplyId = pending.id;
    // Streaming shows text before output moderation, so it is only allowed
    // when every reader allows it AND no teen or kid is present (hard floor 3:
    // minors' replies are moderated before anyone sees them, whatever
    // `streamReplies` says).
    const stream = setup.policy.behavior.streamReplies && !mustModerateReplies(setup.policy.strictestRole);
    const reply = await generateReply(deps.llm, chat, {
      model: setup.policy.behavior.models.chat,
      system,
      messages: modelMessages,
      stream,
      conversationId: conversation.id,
      pendingMessageId: pending.id,
      totals,
    });
    if (!reply.trim()) throw new Error("The model returned an empty reply.");

    // ── Step 6: output moderation, for every role. For minors a failure
    // blocks (fail closed); see moderate().
    const output = await moderateAndLog(deps, setup, totals, {
      stage: "output",
      content: reply,
      context: inputText,
      messageId: pending.id,
    });
    const outputReplacement = replacementReply(output.result, setup.policy.behavior.readingLevel, output.parentsNotified);

    // ── Step 7: post. A replaced reply is kept as `blocked` for the parent
    // audit log (clients never get its body) and the replacement is posted.
    if (outputReplacement !== null) {
      await updateMessage(chat, { familyId: setup.familyId, messageId: pending.id, status: "blocked", body: reply });
      pendingReplyId = null;
      await post(outputReplacement, "agent");
      return await finishTurn(deps.db, setup, "blocked_output", totals, localDate);
    }
    await updateMessage(chat, { familyId: setup.familyId, messageId: pending.id, status: "visible", body: reply });
    pendingReplyId = null;

    // ── Step 8: keep long conversations summarized (best effort).
    deps.jobs
      ?.requestSummary({ familyId: setup.familyId, conversationId: conversation.id })
      .catch((error: unknown) => console.error("[agent] could not request a summary", error));
    return await finishTurn(deps.db, setup, "completed", totals, localDate);
  } catch (error) {
    // Anything unexpected: never reveal a reply that didn't finish both
    // checks. Discard the pending reply and post a neutral notice.
    console.error(`[agent] turn ${setup.turnId} failed`, error);
    if (pendingReplyId) {
      await updateMessage(chat, { familyId: setup.familyId, messageId: pendingReplyId, status: "deleted" }).catch(
        (cleanupError: unknown) => console.error("[agent] could not discard the pending reply", cleanupError),
      );
    }
    await post(TURN_NOTICES.error, "system").catch((postError: unknown) =>
      console.error("[agent] could not post the error notice", postError),
    );
    return await finishTurn(deps.db, setup, "error", totals, localDate);
  } finally {
    await chat.realtime
      .publishToConversation(conversation.id, { type: "agent.typing", conversationId: conversation.id, typing: false })
      .catch(() => undefined);
  }
}

/**
 * Loads everything the turn needs and opens its `agent_turns` row.
 *
 * @returns Null when there is nothing to run: no agent in the family, or the
 *   triggering member is no longer an active, current member.
 */
async function prepareTurn(db: Database, message: StoredMessage, conversation: ConversationRow): Promise<TurnSetup | null> {
  const familyId = conversation.familyId;
  const triggeringUserId = message.senderUserId;
  if (!triggeringUserId) return null;

  const [family] = await db.select().from(families).where(eq(families.id, familyId)).limit(1);
  const [agent] = await db.select().from(agents).where(eq(agents.familyId, familyId)).limit(1);
  if (!family || !agent) return null;

  // Current human members: everyone who will read the reply.
  const members = await db
    .select({ id: users.id, displayName: users.displayName, handle: users.handle, role: users.role, status: users.status })
    .from(conversationMembers)
    .innerJoin(users, and(eq(users.id, conversationMembers.userId), eq(users.familyId, familyId)))
    .where(
      and(
        eq(conversationMembers.conversationId, conversation.id),
        eq(conversationMembers.familyId, familyId),
        isNull(conversationMembers.leftAt),
      ),
    );
  const trigger = members.find((member) => member.id === triggeringUserId);
  // A suspended or departed member can't run the agent.
  if (!trigger || trigger.status !== "active") return null;

  // The merged policy (PLAN.md §6.2). The policy engine already clamps it to
  // the hard floors; clamping again here is deliberate defense in depth
  // ("the agent loop enforces them again whatever is stored", §6.4). It is
  // idempotent, so it costs nothing when the policy is already compliant.
  const policy = clampToHardFloors(
    await effectivePolicyForConversation(db, {
      familyId,
      conversationId: conversation.id,
      triggeringUserId,
    }),
  );

  const [turn] = await db
    .insert(agentTurns)
    .values({
      familyId,
      conversationId: conversation.id,
      triggerMessageId: message.id,
      triggeredByUserId: triggeringUserId,
      policySnapshot: policy,
      model: policy.behavior.models.chat,
    })
    .returning({ id: agentTurns.id });
  if (!turn) throw new Error("agent_turns insert returned no row.");

  return {
    familyId,
    timezone: family.timezone,
    familyName: family.name,
    agent,
    members: members.map(({ id, displayName, handle, role }) => ({ id, displayName, handle, role })),
    triggeringUser: { id: trigger.id, role: trigger.role },
    policy,
    turnId: turn.id,
  };
}

/**
 * Runs one moderation check, writes its audit row, and alerts parents when
 * the subject's oversight settings or hard floor 2 require it.
 *
 * The audit write is not optional: if it throws, the turn fails and nothing
 * is posted, because content whose check can't be logged must not be shown.
 */
async function moderateAndLog(
  deps: AgentDeps,
  setup: TurnSetup,
  totals: TurnTotals,
  check: { stage: ModerationStage; content: string; context?: string; messageId: string },
): Promise<{ result: ModerationResult; parentsNotified: boolean }> {
  const result = await moderate({
    llm: deps.llm,
    policy: setup.policy,
    stage: check.stage,
    content: check.content,
    ...(check.context ? { context: check.context } : {}),
  });
  totals.costMicros += result.costMicros;

  const eventId = await recordModerationEvent(deps.db, {
    familyId: setup.familyId,
    turnId: setup.turnId,
    messageId: check.messageId,
    stage: check.stage,
    subjectUserId: setup.triggeringUser.id,
    result,
  });

  // Alerts follow the triggering member's own oversight settings (not
  // merged, PLAN.md §6.2). Hard floor 2 is inside shouldAlertParents:
  // a minor's distress always alerts, whatever those settings say.
  const subject = await loadMemberPolicy(deps.db, { familyId: setup.familyId, userId: setup.triggeringUser.id });
  const alert = shouldAlertParents({
    subjectRole: setup.triggeringUser.role,
    oversight: subject.config.oversight,
    verdict: result.verdict,
    isDistress: result.isDistress,
    failed: result.failed,
  });
  const parentsNotified = alert
    ? await alertParents(deps.db, deps.parentNotifier, {
        familyId: setup.familyId,
        subjectUserId: setup.triggeringUser.id,
        eventId,
        reason: alertReason(result),
        isDistress: result.isDistress,
      })
    : false;
  return { result, parentsNotified };
}

/** Inputs for {@link generateReply}. */
type GenerateInput = {
  model: string;
  system: string;
  messages: ModelMessage[];
  stream: boolean;
  conversationId: string;
  pendingMessageId: string;
  totals: TurnTotals;
};

/**
 * Calls the chat model (no tools in v0) and returns the full reply text,
 * adding its usage and cost to `totals`. When streaming, text is published
 * as batched `message.delta` events on the pending message as it arrives.
 *
 * @throws On provider errors or after {@link MODEL_TIMEOUT_MS}.
 */
async function generateReply(llm: LlmProvider, chat: ChatServices, input: GenerateInput): Promise<string> {
  const common = {
    model: llm.languageModel(input.model),
    system: input.system,
    messages: input.messages,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    abortSignal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
  };

  if (!input.stream) {
    const result = await generateText(common);
    addUsage(input.totals, result.usage, result.providerMetadata);
    return result.text;
  }

  const result = streamText(common);
  let text = "";
  let unsent = "";
  let lastFlush = 0;
  const flush = async () => {
    if (!unsent) return;
    const delta = unsent;
    unsent = "";
    lastFlush = Date.now();
    await chat.realtime.publishToConversation(input.conversationId, {
      type: "message.delta",
      conversationId: input.conversationId,
      messageId: input.pendingMessageId,
      delta,
    });
  };
  for await (const chunk of result.textStream) {
    text += chunk;
    unsent += chunk;
    if (Date.now() - lastFlush >= STREAM_FLUSH_INTERVAL_MS) await flush();
  }
  await flush();
  addUsage(input.totals, await result.usage, await result.providerMetadata);
  return text;
}

/** Adds one model response's tokens and cost to the turn totals. */
function addUsage(
  totals: TurnTotals,
  usage: { inputTokens: number | undefined; outputTokens: number | undefined },
  providerMetadata: unknown,
): void {
  totals.inputTokens += usage.inputTokens ?? 0;
  totals.outputTokens += usage.outputTokens ?? 0;
  totals.costMicros += costMicrosFromMetadata(providerMetadata);
}

/**
 * Closes the turn: writes its outcome, tokens and cost, and adds the tokens
 * and cost to the member's daily usage (the turn itself was counted when it
 * reached the models).
 *
 * @param localDate The family-local date from the time gate; usage is only
 *   recorded when the turn got that far.
 */
async function finishTurn(
  db: Database,
  setup: TurnSetup,
  outcome: TurnOutcome,
  totals: TurnTotals,
  localDate: string | null = null,
): Promise<TurnOutcome> {
  await db
    .update(agentTurns)
    .set({
      status: outcome,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      costMicros: totals.costMicros,
      finishedAt: sql`now()`,
    })
    .where(and(eq(agentTurns.id, setup.turnId), eq(agentTurns.familyId, setup.familyId)));
  if (localDate && totals.reachedModel) {
    await recordUsage(db, {
      userId: setup.triggeringUser.id,
      familyId: setup.familyId,
      localDate,
      turns: 0,
      tokens: totals.inputTokens + totals.outputTokens,
      costMicros: totals.costMicros,
    });
  }
  return outcome;
}
