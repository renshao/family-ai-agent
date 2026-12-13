/**
 * File routes, for signed-in active members:
 *
 * - `GET  /api/attachments/:id`           an attachment's bytes (generated images, cached speech)
 * - `POST /api/messages/:id/speech`       the agent message read aloud (MP3), made once and cached
 *
 * Who may see a file is decided by `findServableAttachment()` (family, current
 * membership, visible message, passed moderation). Every failure answers the
 * same 404, so a caller can't learn whether a file exists.
 */
import { z } from "zod";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import { findServableAttachment } from "../attachments/service.ts";
import { SpeechError, speakMessage } from "../attachments/speech-cache.ts";
import type { Database } from "../db/client.ts";
import type { ToolServices } from "../tools/services.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** Ids in paths must be UUIDs; anything else is simply "not found". */
const IdParam = z.uuid();

/**
 * Headers for every file response.
 * - `private, no-store`: the file is only for this member; a shared proxy or
 *   CDN must never keep a copy that someone else could be served.
 * - `nosniff`: the browser must use our (verified) content type, never guess.
 * - `sandbox` CSP: if a file is opened directly, it can't run anything.
 */
const FILE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

/** Builds the file routes, mounted at `/api`. */
export function attachmentRoutes(deps: { db: Database; auth: Auth; tools: ToolServices }) {
  const { db, tools } = deps;
  const app = new Hono<AppEnv>();
  // Per route, not `use("*")`: this router is mounted at `/api`, where a
  // wildcard would also catch public routes like `/api/auth/*`.
  const member = requireMember(deps.auth, db);
  const notFound = { error: "not_found" } as const;

  app.get("/attachments/:id", member, async (c) => {
    const id = IdParam.safeParse(c.req.param("id"));
    const store = tools.attachments;
    if (!id.success || !store) return c.json(notFound, 404);
    const actor = c.get("member");
    // The visibility rule (family, membership, visible message, moderation).
    const attachment = await findServableAttachment(db, actor, id.data);
    if (!attachment) return c.json(notFound, 404);
    const data = await store.get(attachment.storageKey);
    if (!data) return c.json(notFound, 404);
    return c.body(new Uint8Array(data), 200, { ...FILE_HEADERS, "Content-Type": attachment.mime });
  });

  app.post("/messages/:id/speech", member, async (c) => {
    const id = IdParam.safeParse(c.req.param("id"));
    if (!id.success) return c.json(notFound, 404);
    const member = c.get("member");
    try {
      const speech = await speakMessage(db, tools, { id: member.id, familyId: member.familyId }, id.data);
      return c.body(new Uint8Array(speech.data), 200, { ...FILE_HEADERS, "Content-Type": speech.mime });
    } catch (error) {
      if (error instanceof SpeechError) {
        return c.json({ error: error.code, message: error.message }, error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 503);
      }
      throw error;
    }
  });

  return app;
}
