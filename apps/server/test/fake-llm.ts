/**
 * Fake language models for tests: an `LlmProvider` whose models return
 * scripted text or tool calls (or throw) without touching the network. Both
 * plain and streamed calls are supported.
 */
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { LlmProvider } from "../src/llm/provider.ts";

/** Token usage reported by every fake response. */
export const FAKE_USAGE = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
};

/** Cost the fake reports in OpenRouter's provider metadata, in USD. */
export const FAKE_COST_USD = 0.0005;

/** Provider metadata as OpenRouter reports it (cost included). */
const FAKE_METADATA = { openrouter: { usage: { cost: FAKE_COST_USD } } };

/** A complete, non-streamed model result with the given text. */
export function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: FAKE_USAGE,
    providerMetadata: FAKE_METADATA,
    warnings: [],
  };
}

/** A scripted tool call: which tool, with which (JSON-serializable) input. */
export type FakeToolCall = { toolName: string; input: unknown };

/** What a fake model answers: reply text, or one or more tool calls. */
export type FakeAnswer = string | { toolCalls: FakeToolCall[] };

/** Counter for unique tool call ids across all fakes. */
let toolCallCounter = 0;

/** The provider-level tool-call parts for scripted calls. */
function toolCallParts(calls: FakeToolCall[]) {
  return calls.map((call) => ({
    type: "tool-call" as const,
    toolCallId: `call-${++toolCallCounter}`,
    toolName: call.toolName,
    input: JSON.stringify(call.input),
  }));
}

/** A complete, non-streamed model result that calls tools. */
function toolCallResult(calls: FakeToolCall[]) {
  return {
    content: toolCallParts(calls),
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
    usage: FAKE_USAGE,
    providerMetadata: FAKE_METADATA,
    warnings: [],
  };
}

/** A streamed model result that calls tools. */
function streamToolCallResult(calls: FakeToolCall[]) {
  return {
    stream: convertArrayToReadableStream([
      ...toolCallParts(calls),
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
        usage: FAKE_USAGE,
        providerMetadata: FAKE_METADATA,
      },
    ]),
  };
}

/** A streamed model result that sends `text` in small chunks. */
function streamResult(text: string) {
  const chunks = text.match(/.{1,8}/gs) ?? [];
  return {
    stream: convertArrayToReadableStream([
      { type: "text-start" as const, id: "t" },
      ...chunks.map((delta) => ({ type: "text-delta" as const, id: "t", delta })),
      { type: "text-end" as const, id: "t" },
      {
        type: "finish" as const,
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: FAKE_USAGE,
        providerMetadata: FAKE_METADATA,
      },
    ]),
  };
}

/** Call options a fake model receives (the AI SDK's provider-level request). */
type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];

/** All text in a request (system prompt, messages and tool results), for scripting answers by content. */
export function promptText(options: CallOptions): string {
  return options.prompt
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => {
              if ("text" in part) return part.text;
              if (part.type === "tool-result") return JSON.stringify(part.output);
              // Images (for the image moderation check): the bytes as text, so
              // a test image can carry a marker word the fake moderator sees.
              if (part.type === "file") {
                // Provider file data is `{ type: "data", data: bytes }` (or base64 text).
                const file = part.data as unknown;
                const data = typeof file === "object" && file !== null && "data" in file ? file.data : file;
                if (data instanceof Uint8Array) return Buffer.from(data).toString("latin1");
                if (typeof data === "string") return Buffer.from(data, "base64").toString("latin1");
              }
              return "";
            })
            .join(" "),
    )
    .join("\n");
}

/** Names of the tools a request offers the model. */
function offeredToolNames(options: CallOptions): string[] {
  return (options.tools ?? []).map((offered) => offered.name);
}

/**
 * Decides a fake model's answer: return the reply text, or throw to simulate
 * a provider error.
 *
 * @param modelId The OpenRouter id the code asked for (tells chat from moderation calls).
 * @param prompt All text the model was sent.
 * @param callIndex 0-based count of calls so far, across all models.
 * @param tools Names of the tools offered in this call (empty when none).
 */
export type FakeResponder = (modelId: string, prompt: string, callIndex: number, tools: string[]) => FakeAnswer;

/**
 * A provider whose every model answers with `respond`. The model ids
 * requested are recorded in `calls`, in order, with the tools each call
 * offered in `toolsOffered`; `streamed` counts streamed calls.
 */
export function fakeLlm(respond: FakeResponder): LlmProvider & {
  calls: string[];
  toolsOffered: string[][];
  streamed: number;
  models: MockLanguageModelV4[];
} {
  const provider = {
    calls: [] as string[],
    toolsOffered: [] as string[][],
    streamed: 0,
    models: [] as MockLanguageModelV4[],
    languageModel(modelId: string) {
      const answer = (options: CallOptions) => {
        const index = provider.calls.length;
        const tools = offeredToolNames(options);
        provider.calls.push(modelId);
        provider.toolsOffered.push(tools);
        return respond(modelId, promptText(options), index, tools);
      };
      const model = new MockLanguageModelV4({
        modelId,
        doGenerate: async (options) => {
          const reply = answer(options);
          return typeof reply === "string" ? textResult(reply) : toolCallResult(reply.toolCalls);
        },
        doStream: async (options) => {
          provider.streamed += 1;
          const reply = answer(options);
          return typeof reply === "string" ? streamResult(reply) : streamToolCallResult(reply.toolCalls);
        },
      });
      provider.models.push(model);
      return model;
    },
  };
  return provider;
}
