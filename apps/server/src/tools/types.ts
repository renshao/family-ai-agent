/**
 * The tool framework's contracts (PLAN.md §7, "model + tool loop: each tool
 * must be permitted; each tool result moderated").
 *
 * A tool declares which policy field gates it and a pure `permitted()` check
 * against the turn's merged policy, including the hard floor it falls under.
 * The runner (`runner.ts`) only describes permitted tools to the model, checks
 * permission again when a call arrives, moderates what the tool returns, and
 * logs every call in `tool_calls`. Tools themselves never decide whether the
 * model may see their output.
 */
import type { EffectivePolicy, ModerationAction, ModerationStage, Role } from "@family-ai/shared";
import type { z } from "zod";
import type { Database } from "../db/client.ts";
import type { LlmProvider } from "../llm/provider.ts";
import type { ModerationResult } from "../moderation/index.ts";
import type { ToolServices } from "./services.ts";

/** An image handed to the moderator together with the text (stage `image`). */
export type ImageInput = {
  /** The raw image bytes. */
  data: Uint8Array;
  /** MIME type, e.g. "image/png". */
  mediaType: string;
};

/** One moderation check a tool asks the turn to run. */
export type ToolModerationCheck = {
  /** Pipeline stage: `tool_output`, `image_prompt`, `image`, or `output` for agent-written text the tool publishes. */
  stage: ModerationStage;
  /** Text to classify (for `image`, a short description such as the prompt the image was made from). */
  content: string;
  /** Optional context for the moderator; not classified itself. */
  context?: string;
  /** The image itself, for stage `image`. */
  image?: ImageInput;
  /** Message the check concerns (e.g. the reply an image is attached to), or null. */
  messageId?: string | null;
};

/**
 * Everything a tool may use during one agent turn. Built by the turn; a tool
 * never loads the policy or the members itself, so it always acts under the
 * same merged, clamped policy the rest of the turn uses.
 */
export type ToolEnvironment = {
  /** Database handle. */
  db: Database;
  /** Model provider (for moderation). */
  llm: LlmProvider;
  /** External services (search, images, calendar, file storage). */
  services: ToolServices;
  /** The turn's merged policy, clamped to the hard floors. */
  policy: EffectivePolicy;
  /** The family; every row a tool reads or writes is scoped to it. */
  familyId: string;
  /** The conversation the turn runs in. */
  conversationId: string;
  /** The agent turn; `tool_calls` and moderation events link to it. */
  turnId: string;
  /** The member whose message started the turn (approval requests are made on their behalf). */
  triggeringUser: { id: string; role: Role };
  /** The family's IANA time zone (calendar dates are read and written in it). */
  timezone: string;
  /** The turn's clock. */
  now: Date;
  /** The pending agent reply; generated images are attached to it. */
  replyMessageId: string;
  /**
   * Runs one moderation check under the turn's merged policy, logs it as a
   * moderation event and adds its cost to the turn. Never throws for a
   * moderator failure: it fails closed (see `moderate()`).
   */
  moderate(check: ToolModerationCheck): Promise<ModerationResult>;
  /** Adds a tool's own provider cost (search, image generation) to the turn totals, in micro-dollars. */
  addCost(costMicros: number): void;
  /** Aborted when the turn gives up (timeout); long-running tools should pass it on. */
  abortSignal?: AbortSignal;
};

/**
 * What a tool returns to the runner.
 *
 * - `ok`: `text` goes to the model after the runner's checks. A tool with
 *   `moderatesOwnOutput` must also report the strictest `verdict` of the
 *   checks it ran itself; without one the runner treats the result as
 *   unchecked and withholds it (fail closed).
 * - `blocked`: the tool's own moderation withheld the content (e.g. an image
 *   prompt). The model gets the neutral withheld notice.
 * - `error`: the tool could not do its job. `message` is shown to the model
 *   and must be safe for it (no secrets, no raw third-party text).
 */
export type ToolOutput =
  | {
      /** Success. */
      status: "ok";
      /** The result for the model, as plain text. */
      text: string;
      /** Strictest verdict of the tool's own moderation checks; required when `moderatesOwnOutput`. */
      verdict?: ModerationAction;
      /** Optional structured data for the audit log (`tool_calls.result`); defaults to `{ text }`. */
      log?: unknown;
    }
  | {
      /** Withheld by the tool's own moderation. */
      status: "blocked";
      /** Optional structured data for the audit log. */
      log?: unknown;
    }
  | {
      /** The tool failed. */
      status: "error";
      /** Model-safe explanation, e.g. "The calendar server could not be reached." */
      message: string;
      /** Optional detail for the audit log (never shown to the model). */
      log?: unknown;
    };

/** A tool as its module defines it, with a typed input. */
export type AgentTool<Input> = {
  /** Name the model calls it by, snake_case, unique, e.g. "web_search". */
  name: string;
  /** What the tool does and when to use it, written for the model. */
  description: string;
  /** Input schema; the model sees it as JSON schema, and every call is validated against it. */
  inputSchema: z.ZodType<Input>;
  /** The policy field that gates the tool, e.g. "tools.webSearch" (for the audit log and docs). */
  policyField: string;
  /**
   * Whether the merged policy permits the tool. Pure. Must re-check the hard
   * floor the tool falls under against `policy.strictestRole`, not trust the
   * clamp done upstream: this is the runtime enforcement of PLAN.md §6.4.
   */
  permitted(policy: EffectivePolicy): boolean;
  /**
   * Whether the tool can run at all in this family right now (its service is
   * configured). Checked after `permitted`; a tool that is not available is
   * not offered. Omit when the tool needs nothing beyond its services.
   */
  available?(env: Pick<ToolEnvironment, "db" | "services" | "familyId" | "policy">): Promise<boolean>;
  /** One line for the system prompt on how to use the tool under this policy. */
  promptHint(policy: EffectivePolicy): string;
  /** True when the tool moderates every piece of external content itself (and reports `verdict`). */
  moderatesOwnOutput?: boolean;
  /** Longest a call may take, in ms; defaults to `TOOL_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Does the work. May throw; the runner turns that into an `error` result. */
  execute(input: Input, env: ToolEnvironment): Promise<ToolOutput>;
};

/**
 * A tool with its input type erased, as the registry and runner hold it.
 * `run` validates the input against the schema itself before executing, so a
 * call never reaches a tool with arguments that don't match its schema, even
 * if it bypassed the AI SDK's own validation.
 */
export type RegisteredTool = Omit<AgentTool<unknown>, "execute" | "inputSchema"> & {
  /** Input schema (for the model's tool description). */
  inputSchema: z.ZodType;
  /**
   * Validates `input`, then executes the tool.
   *
   * @returns The tool's output; `error` when the input does not match the schema.
   */
  run(input: unknown, env: ToolEnvironment): Promise<ToolOutput>;
};

/**
 * Erases a tool's input type for the registry, adding input validation.
 *
 * @param tool The tool definition.
 * @returns The registered tool.
 */
export function defineTool<Input>(tool: AgentTool<Input>): RegisteredTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    policyField: tool.policyField,
    permitted: tool.permitted,
    ...(tool.available ? { available: tool.available } : {}),
    promptHint: tool.promptHint,
    ...(tool.moderatesOwnOutput ? { moderatesOwnOutput: true } : {}),
    ...(tool.timeoutMs ? { timeoutMs: tool.timeoutMs } : {}),
    async run(input, env) {
      const parsed = tool.inputSchema.safeParse(input);
      if (!parsed.success) {
        return { status: "error", message: "The tool's arguments were invalid.", log: { issues: parsed.error.issues } };
      }
      return tool.execute(parsed.data, env);
    },
  };
}
