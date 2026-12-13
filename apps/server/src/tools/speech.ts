/**
 * Text-to-speech for the play button on agent messages (PLAN.md §6.1
 * `tools.tts`). Not a model-callable tool: members press play, the server
 * synthesizes the already-moderated message text once and caches the audio
 * as an attachment (see `routes/speech.ts`).
 */
import { MICROS_PER_USD } from "../llm/provider.ts";
import { openRouterPost, type OpenRouterHttpConfig } from "../llm/openrouter-http.ts";

/**
 * Speech model. Kokoro 82M is the cheapest TTS model on OpenRouter
 * ($0.99 per million characters, about $0.0001 for a typical reply), answers
 * in under a second, and sounds natural (measured 2026-12-14).
 */
export const SPEECH_MODEL = "hexgrad/kokoro-82m";

/** Kokoro voice: "af_heart", a warm American English voice (Kokoro's default). */
export const SPEECH_VOICE = "af_heart";

/**
 * Estimated price per character, in micro-dollars ($0.99 / 1M chars, from
 * OpenRouter's model page, 2026-12-14). The speech endpoint returns raw
 * audio without a cost field, so usage is accounted from this estimate.
 */
export const SPEECH_MICROS_PER_CHAR = (0.99 / 1_000_000) * MICROS_PER_USD;

/** Longest text spoken, in characters (agent replies are much shorter; this bounds cost). */
export const MAX_SPEECH_CHARS = 4000;

/** Largest audio accepted from the provider, in bytes (4000 chars of MP3 is well under 5 MB). */
export const MAX_SPEECH_BYTES = 10 * 1024 * 1024;

/** Synthesized audio. */
export type Speech = {
  /** MP3 bytes. */
  data: Uint8Array;
  /** Always "audio/mpeg". */
  mime: "audio/mpeg";
  /** Estimated cost in micro-dollars. */
  costMicros: number;
};

/** A text-to-speech backend. */
export type SpeechSynthesizer = {
  /**
   * Speaks `text`.
   *
   * @throws On provider errors, empty or oversized audio.
   */
  synthesize(text: string, signal?: AbortSignal): Promise<Speech>;
};

/** True when the bytes look like MP3 (an ID3 tag or an MPEG frame sync). */
function looksLikeMp3(data: Uint8Array): boolean {
  const id3 = data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33;
  const frameSync = data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0;
  return id3 || frameSync;
}

/**
 * Speech through OpenRouter's `/audio/speech` endpoint (OpenAI-compatible),
 * which returns the MP3 bytes directly.
 *
 * @param config OpenRouter key and app name.
 */
export function createOpenRouterSpeechSynthesizer(config: OpenRouterHttpConfig): SpeechSynthesizer {
  return {
    async synthesize(text, signal) {
      const input = text.slice(0, MAX_SPEECH_CHARS);
      const response = await openRouterPost(
        config,
        "/audio/speech",
        { model: SPEECH_MODEL, input, voice: SPEECH_VOICE, response_format: "mp3" },
        signal,
      );
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength === 0 || data.byteLength > MAX_SPEECH_BYTES || !looksLikeMp3(data)) {
        throw new Error("The speech model returned no usable audio.");
      }
      return { data, mime: "audio/mpeg", costMicros: Math.ceil(input.length * SPEECH_MICROS_PER_CHAR) };
    },
  };
}
