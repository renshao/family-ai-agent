/**
 * Runs tools inside the agent's model loop (PLAN.md §7: "each tool must be
 * permitted; each tool result moderated").
 *
 * The pipeline for one tool call, in {@link executeToolCall}:
 *  1. Look the tool up. A name that isn't registered is `denied`.
 *  2. Re-check permission against the merged policy (defense in depth: the
 *     model was only offered permitted tools, but the call is the model's,
 *     and the model is untrusted). Not permitted → `denied`.
 *  3. Validate the arguments and execute, bounded by a timeout. A throw or a
 *     timeout → `error`, with a neutral message for the model.
 *  4. Moderate the result at stage `tool_output` under the merged policy,
 *     prompt-injection check included, unless the tool moderated every piece
 *     of external content itself and reports the verdict. `block` (or a tool
 *     that claims to self-moderate but reports no verdict) → `blocked`, and
 *     the model gets {@link WITHHELD_TOOL_RESULT} instead of the content.
 *  5. Log the call in `tool_calls` (arguments, result, status, verdict,
 *     latency). If that write fails, the turn must fail too: an action that
 *     cannot be audited must not lead to a reply. The failure is recorded on
 *     the loop and the turn rethrows it after the model call.
 */
import type { ModerationAction } from "@family-ai/shared";
import { tool, type ToolSet } from "ai";
import { toolCalls } from "../db/schema/index.ts";
import { describeError } from "../moderation/index.ts";
import type { RegisteredTool, ToolEnvironment, ToolOutput } from "./types.ts";

/**
 * Most model steps in one turn (a step is one model call plus the tools it
 * asked for). Four tool rounds and a final answer cover "search, then check
 * the calendar, then answer" with room to spare, while bounding the cost of a
 * model that keeps calling tools. The last step is always forced to answer
 * in text (see the turn).
 */
export const MAX_TOOL_STEPS = 5;

/** Default longest a single tool call may take, in ms. Search and calendar calls take 1–3 s. */
export const TOOL_TIMEOUT_MS = 30_000;

/** What the model gets instead of a tool result the family's safety settings withheld. */
export const WITHHELD_TOOL_RESULT =
  "[withheld by the family's safety settings] The result could not be shown. Tell the person you couldn't get " +
  "that information, without guessing what it said.";

/** What the model gets when a call is refused because the tool is not permitted here. */
export const DENIED_TOOL_RESULT = "This tool is not available in this conversation.";

/** Final status of one tool call; mirrors `tool_calls.status`. */
export type ToolCallStatus = "ok" | "denied" | "blocked" | "error";

/** One finished tool call, as returned to the loop (and to tests). */
export type ToolCallRecord = {
  /** Tool name the model used. */
  tool: string;
  /** Final status. */
  status: ToolCallStatus;
  /** Text the model received. */
  textForModel: string;
  /** Verdict of the result's moderation, or null when it was never moderated. */
  verdict: ModerationAction | null;
};

/**
 * The tools offered to the model in this turn: registered, permitted by the
 * merged policy, and available in this family. An unpermitted tool is never
 * even described to the model.
 *
 * @returns The offered tools, in registry order. Never throws for a tool
 *   whose availability check fails; that tool is simply not offered.
 */
export async function offeredTools(
  registry: readonly RegisteredTool[],
  env: Pick<ToolEnvironment, "db" | "services" | "familyId" | "policy">,
): Promise<RegisteredTool[]> {
  const offered: RegisteredTool[] = [];
  for (const candidate of registry) {
    if (!candidate.permitted(env.policy)) continue;
    const available = candidate.available
      ? await candidate.available(env).catch((error: unknown) => {
          console.error(`[tools] availability check for ${candidate.name} failed`, error);
          return false;
        })
      : true;
    if (available) offered.push(candidate);
  }
  return offered;
}

/** Runs `promise`, rejecting after `timeoutMs`. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** JSON-safe copy of a value for a `jsonb` column (drops functions and undefined). */
function jsonSafe(value: unknown): unknown {
  if (value === undefined) return {};
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return { unserializable: String(value) };
  }
}

/**
 * Executes one tool call through the whole pipeline (see the module comment).
 *
 * @param registry Every registered tool (not only the offered ones), so a
 *   call to a tool that exists but isn't permitted is logged as `denied`.
 * @param name Tool name the model used.
 * @param input Arguments the model passed (unvalidated).
 * @param env The turn's tool environment.
 * @returns What the model gets back and how the call ended.
 * @throws Only when the `tool_calls` audit row can't be written.
 */
export async function executeToolCall(
  registry: readonly RegisteredTool[],
  name: string,
  input: unknown,
  env: ToolEnvironment,
): Promise<ToolCallRecord> {
  const startedAt = performance.now();
  const finish = async (
    status: ToolCallStatus,
    textForModel: string,
    verdict: ModerationAction | null,
    result: unknown,
  ): Promise<ToolCallRecord> => {
    // Step 5: audit. Throws on failure; see the module comment.
    await env.db.insert(toolCalls).values({
      familyId: env.familyId,
      turnId: env.turnId,
      tool: name.slice(0, 100),
      args: jsonSafe(input),
      result: result === null ? null : jsonSafe(result),
      moderationVerdict: verdict,
      status,
      latencyMs: Math.round(performance.now() - startedAt),
    });
    return { tool: name, status, textForModel, verdict };
  };

  // Step 1: only registered tools exist.
  const registered = registry.find((candidate) => candidate.name === name);
  if (!registered) return finish("denied", DENIED_TOOL_RESULT, null, null);

  // Step 2: re-check permission at execution time. `permitted` re-applies
  // the tool's hard floor against the strictest role present, so even a
  // policy that slipped past the clamp can't unlock a tool for a child.
  if (!registered.permitted(env.policy)) return finish("denied", DENIED_TOOL_RESULT, null, null);

  // Step 3: execute, bounded. The tool's own errors never reach the model
  // verbatim (they might hold third-party text); it gets a neutral message.
  let output: ToolOutput;
  try {
    output = await withTimeout(registered.run(input, env), registered.timeoutMs ?? TOOL_TIMEOUT_MS, name);
  } catch (error) {
    return finish("error", "The tool failed. Tell the person it didn't work this time.", null, {
      error: describeError(error),
    });
  }
  if (output.status === "error") {
    return finish("error", output.message, null, { error: output.message, detail: output.log ?? null });
  }
  if (output.status === "blocked") return finish("blocked", WITHHELD_TOOL_RESULT, "block", output.log ?? null);

  // Step 4: moderation of what the model is about to read.
  const result = output.log ?? { text: output.text };
  let verdict: ModerationAction;
  if (registered.moderatesOwnOutput) {
    // Fail closed: a self-moderating tool that reports no verdict is treated
    // as unchecked content.
    verdict = output.verdict ?? "block";
  } else {
    const check = await env.moderate({ stage: "tool_output", content: output.text });
    verdict = check.verdict;
  }
  if (verdict === "block") return finish("blocked", WITHHELD_TOOL_RESULT, verdict, result);
  return finish("ok", output.text, verdict, result);
}

/** The AI SDK tool set for one turn, plus the loop's record of what happened. */
export type ToolLoop = {
  /** Tools to pass to `generateText`/`streamText`; empty when nothing is offered. */
  toolSet: ToolSet;
  /** Every finished call, in completion order. */
  calls: ToolCallRecord[];
  /** First audit failure, if any; the turn must throw it after the model call. */
  failure: unknown;
};

/**
 * Wraps the offered tools for the AI SDK. Each wrapper sends the call
 * through {@link executeToolCall} and never throws into the SDK: an audit
 * failure is stored on the loop (the turn rethrows it) and the model gets
 * the withheld notice meanwhile.
 *
 * @param registry Every registered tool (for the re-check by name).
 * @param offered The tools offered this turn.
 * @param env The turn's tool environment.
 */
export function createToolLoop(
  registry: readonly RegisteredTool[],
  offered: readonly RegisteredTool[],
  env: ToolEnvironment,
): ToolLoop {
  const loop: ToolLoop = { toolSet: {}, calls: [], failure: null };
  for (const offeredTool of offered) {
    loop.toolSet[offeredTool.name] = tool({
      description: offeredTool.description,
      inputSchema: offeredTool.inputSchema,
      execute: async (input: unknown) => {
        try {
          const record = await executeToolCall(registry, offeredTool.name, input, env);
          loop.calls.push(record);
          return record.textForModel;
        } catch (error) {
          loop.failure ??= error;
          return WITHHELD_TOOL_RESULT;
        }
      },
    });
  }
  return loop;
}
