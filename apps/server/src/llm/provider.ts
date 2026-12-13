/**
 * Access to language models through OpenRouter (Vercel AI SDK provider).
 *
 * Everything that calls a model (the agent loop, moderation, summaries) takes
 * an `LlmProvider` instead of building its own client, so tests can inject a
 * fake model (`MockLanguageModelV4` from `ai/test`) and never touch the network.
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import type { Config } from "../config.ts";

/** Builds language models by OpenRouter model id. */
export type LlmProvider = {
  /**
   * Returns the model for `modelId` (e.g. "anthropic/claude-haiku-5.5").
   * Cost accounting is switched on, so each response carries its USD cost
   * (read it with {@link costMicrosFromMetadata}).
   */
  languageModel(modelId: string): LanguageModel;
};

/**
 * Creates the OpenRouter-backed provider.
 *
 * @returns The provider, or null when `OPENROUTER_API_KEY` is not set. Callers
 *   must treat null as "no model available": the agent does not run, and
 *   moderation fails closed (blocks) rather than letting content through unchecked.
 */
export function createLlmProvider(config: Pick<Config, "OPENROUTER_API_KEY" | "APP_NAME">): LlmProvider | null {
  if (!config.OPENROUTER_API_KEY) return null;
  const openrouter = createOpenRouter({
    apiKey: config.OPENROUTER_API_KEY,
    // We talk to OpenRouter itself, so its newer request fields can be used.
    compatibility: "strict",
    // Shown on the OpenRouter dashboard so the operator can tell traffic apart.
    headers: { "X-Title": config.APP_NAME },
  });
  return {
    languageModel: (modelId) => openrouter(modelId, { usage: { include: true } }),
  };
}

/** Micro-dollars per US dollar; costs are stored as integers of 1/1,000,000 USD. */
export const MICROS_PER_USD = 1_000_000;

/**
 * Reads the request cost OpenRouter reports in a response's provider
 * metadata, in millionths of a USD.
 *
 * @param providerMetadata `result.providerMetadata` (or a step's) from the AI SDK.
 * @returns Cost in micro-dollars, rounded up; 0 when the provider reported none
 *   (e.g. a fake model in tests).
 */
export function costMicrosFromMetadata(providerMetadata: unknown): number {
  const usage = (providerMetadata as { openrouter?: { usage?: { cost?: unknown } } } | undefined)?.openrouter
    ?.usage;
  const cost = typeof usage?.cost === "number" && Number.isFinite(usage.cost) ? usage.cost : 0;
  return Math.ceil(cost * MICROS_PER_USD);
}
