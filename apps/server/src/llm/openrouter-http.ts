/**
 * Plain HTTP calls to OpenRouter for the endpoints the AI SDK provider does
 * not cover the way the tools need them: web search results as raw data,
 * image generation, and text-to-speech.
 *
 * Kept tiny on purpose: one function that sends a JSON request with the
 * operator's key and turns non-2xx answers into errors. The tool adapters
 * (`tools/web-search.ts`, `tools/image.ts`, `speech/`) build on it, and
 * tests replace those adapters with fakes, so nothing here runs in unit tests.
 */
import { MICROS_PER_USD } from "./provider.ts";

/** OpenRouter's API base URL. */
export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1";

/** Connection settings for {@link openRouterPost}. */
export type OpenRouterHttpConfig = {
  /** The operator's OpenRouter API key. Sent only to OpenRouter, never logged. */
  apiKey: string;
  /** App name shown on the OpenRouter dashboard (`X-Title`), so the operator can tell traffic apart. */
  appName: string;
};

/** Thrown when OpenRouter answers with a non-2xx status. The message never contains the key. */
export class OpenRouterHttpError extends Error {
  override name = "OpenRouterHttpError";
  /** HTTP status OpenRouter returned. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * POSTs a JSON body to an OpenRouter endpoint.
 *
 * @param config Key and app name.
 * @param path Endpoint path below {@link OPENROUTER_API_URL}, e.g. "/chat/completions".
 * @param body JSON request body.
 * @param signal Aborts the request (timeouts, cancelled turns).
 * @returns The successful response; the caller reads JSON or bytes from it.
 * @throws OpenRouterHttpError on a non-2xx status (with OpenRouter's error
 *   message, truncated), or the fetch error on network failure or abort.
 */
export async function openRouterPost(
  config: OpenRouterHttpConfig,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetch(`${OPENROUTER_API_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      "X-Title": config.appName,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string") message = parsed.error.message;
    } catch {
      // Not JSON: keep the raw text.
    }
    throw new OpenRouterHttpError(response.status, `OpenRouter ${path} returned ${response.status}: ${message.slice(0, 300)}`);
  }
  return response;
}

/**
 * Reads the USD cost OpenRouter reports in a chat-completions response body
 * (`usage.cost`, present because requests ask for `usage: { include: true }`).
 *
 * @returns Cost in micro-dollars, rounded up; 0 when absent.
 */
export function costMicrosFromUsage(body: unknown): number {
  const cost = (body as { usage?: { cost?: unknown } } | null)?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? Math.ceil(cost * MICROS_PER_USD) : 0;
}
