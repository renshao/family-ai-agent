/**
 * Fake language models for tests: an `LlmProvider` whose models return
 * scripted text (or throw) without touching the network. Both plain and
 * streamed calls are supported.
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

/** All text in a request (system prompt and messages), for scripting answers by content. */
export function promptText(options: CallOptions): string {
  return options.prompt
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => ("text" in part ? part.text : "")).join(" "),
    )
    .join("\n");
}

/**
 * Decides a fake model's answer: return the reply text, or throw to simulate
 * a provider error.
 *
 * @param modelId The OpenRouter id the code asked for (tells chat from moderation calls).
 * @param prompt All text the model was sent.
 * @param callIndex 0-based count of calls so far, across all models.
 */
export type FakeResponder = (modelId: string, prompt: string, callIndex: number) => string;

/**
 * A provider whose every model answers with `respond`. The model ids
 * requested are recorded in `calls`, in order; `streamed` counts streamed calls.
 */
export function fakeLlm(respond: FakeResponder): LlmProvider & {
  calls: string[];
  streamed: number;
  models: MockLanguageModelV4[];
} {
  const provider = {
    calls: [] as string[],
    streamed: 0,
    models: [] as MockLanguageModelV4[],
    languageModel(modelId: string) {
      const answer = (options: CallOptions) => {
        const index = provider.calls.length;
        provider.calls.push(modelId);
        return respond(modelId, promptText(options), index);
      };
      const model = new MockLanguageModelV4({
        modelId,
        doGenerate: async (options) => textResult(answer(options)),
        doStream: async (options) => {
          provider.streamed += 1;
          return streamResult(answer(options));
        },
      });
      provider.models.push(model);
      return model;
    },
  };
  return provider;
}
