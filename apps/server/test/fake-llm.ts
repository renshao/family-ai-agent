/**
 * Fake language models for tests: an `LlmProvider` whose models return
 * scripted text (or throw) without touching the network.
 */
import { MockLanguageModelV4 } from "ai/test";
import type { LlmProvider } from "../src/llm/provider.ts";

/** Token usage reported by every fake response. */
export const FAKE_USAGE = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
};

/** Cost the fake reports in OpenRouter's provider metadata, in USD. */
export const FAKE_COST_USD = 0.0005;

/** A complete, non-streamed model result with the given text. */
export function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: FAKE_USAGE,
    providerMetadata: { openrouter: { usage: { cost: FAKE_COST_USD } } },
    warnings: [],
  };
}

/**
 * A provider whose every model answers with `respond(modelId, callIndex)`.
 * Return a string for a text reply, or throw to simulate a provider error.
 * The model ids requested are recorded in `calls`.
 */
export function fakeLlm(respond: (modelId: string, callIndex: number) => string): LlmProvider & {
  calls: string[];
  models: MockLanguageModelV4[];
} {
  const calls: string[] = [];
  const models: MockLanguageModelV4[] = [];
  return {
    calls,
    models,
    languageModel(modelId) {
      const model = new MockLanguageModelV4({
        modelId,
        doGenerate: async () => {
          const index = calls.length;
          calls.push(modelId);
          return textResult(respond(modelId, index));
        },
      });
      models.push(model);
      return model;
    },
  };
}
