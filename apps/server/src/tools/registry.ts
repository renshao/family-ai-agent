/**
 * Every tool the agent can have. Which ones a turn actually offers depends on
 * the merged policy (each tool's `permitted`) and on what the family has set
 * up (each tool's `available`); see `runner.ts`.
 */
import { createCalendarEventTool, listCalendarEventsTool, proposeCalendarEventTool } from "./calendar.ts";
import { generateImageTool } from "./image.ts";
import type { RegisteredTool } from "./types.ts";
import { webSearchTool } from "./web-search.ts";

/** All tools, in the order they are described to the model. Names must be unique. */
export const TOOL_REGISTRY: readonly RegisteredTool[] = [
  webSearchTool,
  listCalendarEventsTool,
  proposeCalendarEventTool,
  createCalendarEventTool,
  generateImageTool,
];
