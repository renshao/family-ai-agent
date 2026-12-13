/**
 * The `generate_image` tool (PLAN.md §6.1 `tools.imageGen`, hard floor 1).
 *
 * Pipeline, each step failing closed:
 *  1. Moderate the prompt at stage `image_prompt` under the merged policy.
 *     `block` (explicit content is always blocked, for every role) → nothing
 *     is generated.
 *  2. Generate with the merged policy's image model (`behavior.models.image`).
 *  3. Check the bytes really are a PNG, JPEG or WebP image.
 *  4. Moderate the image itself at stage `image` (the moderation model looks
 *     at the picture). `block`, or any moderator failure (which fails closed
 *     to `block` at this stage for every role) → the image is discarded,
 *     never stored.
 *  5. Store the file and an `attachments` row on the agent's pending reply,
 *     with the image check's verdict as `moderation_status`.
 * The reply's own output moderation still runs afterwards, and the image is
 * only served while the reply is `visible` (see `attachments/service.ts`).
 */
import { strictestAction } from "@family-ai/shared";
import { z } from "zod";
import { recordAttachment } from "../attachments/service.ts";
import { sniffImageType, type AttachmentStore } from "../attachments/storage.ts";
import { costMicrosFromUsage, openRouterPost, type OpenRouterHttpConfig } from "../llm/openrouter-http.ts";
import { defineTool, type ToolEnvironment } from "./types.ts";

/** Most pictures one reply may try to make (blocked tries count). Bounds cost (about $0.03 each) and keeps a bubble readable. */
export const MAX_IMAGES_PER_REPLY = 2;

/** Largest generated image accepted, in bytes. Gemini's images are about 0.3–1 MB. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Longest image generation plus both checks may take, in ms (generation alone takes ~5 s). */
export const IMAGE_TOOL_TIMEOUT_MS = 90_000;

/** A generated image. */
export type GeneratedImage = {
  /** Raw bytes. */
  data: Uint8Array;
  /** MIME type the provider declared (verified again by sniffing). */
  mediaType: string;
  /** Provider cost in micro-dollars. */
  costMicros: number;
};

/** An image generation backend. */
export type ImageGenerator = {
  /**
   * Generates one image.
   *
   * @throws On provider errors or when no image came back.
   */
  generate(request: { model: string; prompt: string; signal?: AbortSignal }): Promise<GeneratedImage>;
};

/** The parts of an OpenRouter image response we read. */
const ImageResponse = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          images: z.array(z.object({ image_url: z.object({ url: z.string() }) })).optional(),
        }),
      }),
    )
    .min(1),
});

/**
 * Image generation through OpenRouter's chat completions with
 * `modalities: ["image", "text"]` (the image-output models such as Gemini
 * Flash Image). The image comes back as a base64 data URL.
 *
 * @param config OpenRouter key and app name.
 */
export function createOpenRouterImageGenerator(config: OpenRouterHttpConfig): ImageGenerator {
  return {
    async generate(request) {
      const response = await openRouterPost(
        config,
        "/chat/completions",
        {
          model: request.model,
          messages: [{ role: "user", content: request.prompt }],
          modalities: ["image", "text"],
          usage: { include: true },
        },
        request.signal,
      );
      const body = (await response.json()) as unknown;
      const parsed = ImageResponse.safeParse(body);
      const url = parsed.success ? parsed.data.choices[0]?.message.images?.[0]?.image_url.url : undefined;
      const match = url ? /^data:([^;,]+);base64,(.+)$/s.exec(url) : null;
      if (!match) throw new Error("The image model returned no image.");
      return {
        data: Buffer.from(match[2]!, "base64"),
        mediaType: match[1]!,
        costMicros: costMicrosFromUsage(body),
      };
    },
  };
}

/** Input of `generate_image`. */
const GenerateImageInput = z.object({
  /** A full description of the picture. */
  prompt: z
    .string()
    .trim()
    .min(3)
    .max(1000)
    .describe("Detailed description of the picture: subject, setting, style (e.g. cartoon, watercolour), colours."),
});

/**
 * Image attempts per turn (one environment per turn). Counted synchronously
 * before any await, so parallel calls in one model step can't all slip past
 * the limit. Blocked attempts count too: they cost a moderation call and
 * repeated tries at a blocked picture should stop.
 */
const attemptsByTurn = new WeakMap<ToolEnvironment, number>();

/** Reserves one image attempt for this turn; false once the limit is reached. */
function reserveAttempt(env: ToolEnvironment): boolean {
  const used = attemptsByTurn.get(env) ?? 0;
  if (used >= MAX_IMAGES_PER_REPLY) return false;
  attemptsByTurn.set(env, used + 1);
  return true;
}

/** Stores the file and its row; removes the file again if the row can't be written. */
async function storeImage(
  store: AttachmentStore,
  db: Parameters<typeof recordAttachment>[0],
  input: { familyId: string; messageId: string; data: Uint8Array; mime: string; verdict: "allow" | "flag" },
) {
  const storageKey = await store.put(input.familyId, input.data, input.mime);
  try {
    return await recordAttachment(db, {
      familyId: input.familyId,
      messageId: input.messageId,
      kind: "image",
      storageKey,
      mime: input.mime,
      bytes: input.data.byteLength,
      moderationStatus: input.verdict,
    });
  } catch (error) {
    await store.remove(storageKey).catch(() => undefined);
    throw error;
  }
}

/** The `generate_image` tool. */
export const generateImageTool = defineTool({
  name: "generate_image",
  description:
    "Create a picture from a text description. The picture is attached to your reply automatically; " +
    "don't paste links or describe it as a file.",
  inputSchema: GenerateImageInput,
  policyField: "tools.imageGen",
  moderatesOwnOutput: true,
  timeoutMs: IMAGE_TOOL_TIMEOUT_MS,
  // Needs the merged permission (only if everyone allows it, §6.2) and an
  // image model. Hard floor 1 (no explicit images, for any role) has no
  // setting to re-check: it is enforced by the two moderation checks in
  // `execute`, which always block explicit content.
  permitted: (policy) => policy.tools.imageGen && policy.behavior.models.image !== null,
  available: async (env) => env.services.images !== null && env.services.attachments !== null,
  promptHint: () =>
    `generate_image: draw a picture when asked (at most ${MAX_IMAGES_PER_REPLY} per reply). It is attached to your reply.`,
  async execute(input, env) {
    const model = env.policy.behavior.models.image;
    const { images, attachments: store } = env.services;
    if (!model || !images || !store) return { status: "error", message: "Image generation is not available here." };
    if (!reserveAttempt(env)) {
      return { status: "error", message: `At most ${MAX_IMAGES_PER_REPLY} pictures per reply.` };
    }

    // Step 1: the prompt is checked before anything is generated.
    const promptCheck = await env.moderate({ stage: "image_prompt", content: input.prompt });
    if (promptCheck.verdict === "block") return { status: "blocked", log: { prompt: input.prompt, stage: "image_prompt" } };

    // Step 2: generate.
    const generated = await images.generate({
      model,
      prompt: input.prompt,
      ...(env.abortSignal ? { signal: env.abortSignal } : {}),
    });
    env.addCost(generated.costMicros);

    // Step 3: only real images of a type we serve, within the size limit.
    const mime = sniffImageType(generated.data);
    if (!mime || generated.data.byteLength > MAX_IMAGE_BYTES) {
      return { status: "error", message: "The picture couldn't be created.", log: { declared: generated.mediaType } };
    }

    // Step 4: the image itself, seen by the (vision-capable) moderation model.
    const imageCheck = await env.moderate({
      stage: "image",
      content: "(the attached image)",
      context: `Prompt the image was generated from: ${input.prompt}`,
      image: { data: generated.data, mediaType: mime },
      messageId: env.replyMessageId,
    });
    if (imageCheck.verdict === "block") {
      // Discarded: a blocked image is never written to disk.
      return { status: "blocked", log: { prompt: input.prompt, stage: "image" } };
    }

    // Step 5: store and attach to the pending reply.
    const row = await storeImage(store, env.db, {
      familyId: env.familyId,
      messageId: env.replyMessageId,
      data: generated.data,
      mime,
      verdict: imageCheck.verdict,
    });
    return {
      status: "ok",
      text: "The picture was created and will be shown with your reply. Mention it briefly; don't describe it as a link.",
      verdict: strictestAction(promptCheck.verdict, imageCheck.verdict),
      log: { prompt: input.prompt, attachmentId: row.id, bytes: row.bytes, mime },
    };
  },
});
