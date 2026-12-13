/**
 * External services the tools use, built once from the server config and
 * shared by the agent loop and the HTTP routes. Tests build their own with
 * fakes, so no unit test touches the network.
 */
import { createLocalAttachmentStore, type AttachmentStore } from "../attachments/storage.ts";
import type { Config } from "../config.ts";
import { tsdavCalendarClientFactory, type CalendarClientFactory } from "../integrations/caldav/client.ts";
import { createSecretBox, type SecretBox } from "../integrations/secret-box.ts";
import { createWebPushSend, type PushSend } from "../push/web-push.ts";
import { createOpenRouterImageGenerator, type ImageGenerator } from "./image.ts";
import { createOpenRouterSpeechSynthesizer, type SpeechSynthesizer } from "./speech.ts";
import { createOpenRouterSearchProvider, type SearchProvider } from "./web-search.ts";

/** The services behind the tools. A null service means its tool is not offered. */
export type ToolServices = {
  /** Web search backend, or null without an OpenRouter key. */
  search: SearchProvider | null;
  /**
   * Opens and seals integration secrets, or null without
   * `INTEGRATIONS_ENCRYPTION_KEY` (then no integration, such as the
   * calendar, can be set up or used).
   */
  secretBox: SecretBox | null;
  /** Builds CalDAV clients for the family calendar. */
  calendarClients: CalendarClientFactory;
  /** Web push, for telling parents about calendar proposals; null when push is off. */
  pushSend: PushSend | null;
  /** Image generation backend, or null without an OpenRouter key. */
  images: ImageGenerator | null;
  /** Text-to-speech backend for the play button, or null without an OpenRouter key. */
  speech: SpeechSynthesizer | null;
  /** Where generated files (images, cached speech) are kept, under `DATA_DIR`. */
  attachments: AttachmentStore | null;
};

/**
 * Builds the production services from the config.
 *
 * @param config Server config.
 * @returns Services; those that need a key are null when it is missing.
 */
export function createToolServices(config: Config): ToolServices {
  const openRouter = config.OPENROUTER_API_KEY ? { apiKey: config.OPENROUTER_API_KEY, appName: config.APP_NAME } : null;
  return {
    search: openRouter ? createOpenRouterSearchProvider(openRouter) : null,
    secretBox: config.INTEGRATIONS_ENCRYPTION_KEY ? createSecretBox(config.INTEGRATIONS_ENCRYPTION_KEY) : null,
    calendarClients: tsdavCalendarClientFactory,
    pushSend: createWebPushSend(config),
    images: openRouter ? createOpenRouterImageGenerator(openRouter) : null,
    speech: openRouter ? createOpenRouterSpeechSynthesizer(openRouter) : null,
    attachments: createLocalAttachmentStore(config.DATA_DIR),
  };
}
