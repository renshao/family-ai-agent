/**
 * External services the tools use, built once from the server config and
 * shared by the agent loop and the HTTP routes. Tests build their own with
 * fakes, so no unit test touches the network.
 */
import type { Config } from "../config.ts";
import { createOpenRouterSearchProvider, type SearchProvider } from "./web-search.ts";

/** The services behind the tools. A null service means its tool is not offered. */
export type ToolServices = {
  /** Web search backend, or null without an OpenRouter key. */
  search: SearchProvider | null;
};

/**
 * Builds the production services from the config.
 *
 * @param config Server config; only the OpenRouter key and app name are read.
 * @returns Services; those that need a key are null when it is missing.
 */
export function createToolServices(config: Pick<Config, "OPENROUTER_API_KEY" | "APP_NAME">): ToolServices {
  const openRouter = config.OPENROUTER_API_KEY ? { apiKey: config.OPENROUTER_API_KEY, appName: config.APP_NAME } : null;
  return {
    search: openRouter ? createOpenRouterSearchProvider(openRouter) : null,
  };
}
