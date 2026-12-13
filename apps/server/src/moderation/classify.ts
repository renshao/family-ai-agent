/**
 * One call to the moderation model: send the content with instructions built
 * from the merged policy, get back a validated {@link Classification}.
 *
 * This function never decides anything and never fails open: every problem
 * (network error, abort, timeout, output that is not valid JSON, output that
 * does not match the schema, references to custom rules that don't exist)
 * becomes a thrown `ModerationError`. `moderate()` catches it and fails closed.
 */
import type { EffectivePolicy, ModerationStage } from "@family-ai/shared";
import { generateText, Output } from "ai";
import { costMicrosFromMetadata, type LlmProvider } from "../llm/provider.ts";
import { Classification } from "./classification.ts";
import { buildModeratorRequest } from "./instructions.ts";

/**
 * Retries the AI SDK makes on a transient provider error, within the overall
 * moderation timeout. One retry rides out a dropped connection without
 * stretching a turn much; the timeout still bounds the total.
 */
const MODERATION_MAX_RETRIES = 1;

/** Thrown when the moderator could not produce a valid classification. Always handled by failing closed. */
export class ModerationError extends Error {
  override name = "ModerationError";
}

/** Inputs for {@link classifyContent}. */
export type ClassifyOptions = {
  /** Model provider. */
  llm: LlmProvider;
  /** OpenRouter id of the moderation model (normally `policy.behavior.models.moderation`). */
  model: string;
  /** Merged policy of the conversation; only its custom rules shape the instructions. */
  policy: Pick<EffectivePolicy, "content">;
  /** Pipeline stage of the check. */
  stage: ModerationStage;
  /** Text to classify. */
  content: string;
  /** Optional recent conversation, to help interpret the content. */
  context?: string;
  /**
   * An image to classify together with the text (stage `image`). The
   * moderation model must accept image input (the default, GPT-6 Luna, does);
   * a model that rejects it makes the call fail, which fails closed.
   */
  image?: { data: Uint8Array; mediaType: string };
  /** Aborts the call (used for the moderation timeout). An abort is a failure. */
  abortSignal?: AbortSignal;
};

/** A successful classification and what it cost. */
export type ClassifyResult = {
  /** The validated classification. */
  classification: Classification;
  /** Moderation model id that produced it. */
  model: string;
  /** Cost of the call in millionths of a USD (0 when the provider reports none). */
  costMicros: number;
  /** Prompt tokens used. */
  inputTokens: number;
  /** Completion tokens used (including reasoning). */
  outputTokens: number;
};

/**
 * Classifies content with the moderation model.
 *
 * @returns The validated classification with usage and cost.
 * @throws ModerationError when the call fails, is aborted, or returns output
 *   that is not a valid classification. Callers must treat this as "content
 *   not checked" and fail closed.
 */
export async function classifyContent(options: ClassifyOptions): Promise<ClassifyResult> {
  const customRules = options.policy.content.customRules;
  const request = buildModeratorRequest({
    stage: options.stage,
    customRules,
    content: options.content,
    context: options.context,
  });

  let result;
  try {
    result = await generateText({
      model: options.llm.languageModel(options.model),
      instructions: request.instructions,
      // With an image, the prompt text and the image travel together as one
      // user message; otherwise the prompt is plain text.
      ...(options.image
        ? {
            messages: [
              {
                role: "user" as const,
                content: [
                  { type: "text" as const, text: request.prompt },
                  { type: "image" as const, image: options.image.data, mediaType: options.image.mediaType },
                ],
              },
            ],
          }
        : { prompt: request.prompt }),
      output: Output.object({ schema: Classification, name: "classification" }),
      // Deterministic as far as the provider allows: the same content should get the same label.
      temperature: 0,
      maxRetries: MODERATION_MAX_RETRIES,
      abortSignal: options.abortSignal,
    });
  } catch (error) {
    throw new ModerationError(`moderation call failed: ${describeError(error)}`, { cause: error });
  }

  // Reading `output` throws when the model's text was not valid JSON for the
  // schema. Parse again with zod ourselves anyway: the moderator is untrusted,
  // and this must not depend on SDK internals.
  let parsed;
  try {
    parsed = Classification.safeParse(result.output);
  } catch (error) {
    throw new ModerationError(`moderator output unparseable: ${describeError(error)}`, { cause: error });
  }
  if (!parsed.success) {
    throw new ModerationError(`moderator output invalid: ${parsed.error.message}`);
  }

  // A custom-rule number that names no rule means the model misread its
  // instructions; we cannot know which rule it meant, so the whole
  // classification is untrustworthy and the check fails (closed).
  const classification = parsed.data;
  for (const ruleNumber of classification.customRuleViolations) {
    if (ruleNumber < 1 || ruleNumber > customRules.length) {
      throw new ModerationError(`moderator cited custom rule ${ruleNumber}, but there are ${customRules.length}`);
    }
  }
  classification.customRuleViolations = [...new Set(classification.customRuleViolations)].sort((a, b) => a - b);

  return {
    classification,
    model: options.model,
    costMicros: costMicrosFromMetadata(result.providerMetadata),
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
  };
}

/** Short, log-safe description of an unknown error. Never includes request bodies or keys. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 500);
  return String(error).slice(0, 500);
}
