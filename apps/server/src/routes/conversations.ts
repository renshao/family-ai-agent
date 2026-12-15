/**
 * Chat routes, all for signed-in active members, all scoped to the member's
 * own family by the services they call:
 *
 * - `GET    /api/directory`                              family members and the agent
 * - `GET    /api/conversations`                          my conversations (agent DM first)
 * - `POST   /api/conversations`                          create a group
 * - `GET    /api/conversations/:id`                      one conversation
 * - `PATCH  /api/conversations/:id`                      rename / change agent mode (groups)
 * - `POST   /api/conversations/:id/members`              add members (groups)
 * - `DELETE /api/conversations/:id/members/:userId`      remove a member, or leave (own id)
 * - `PUT    /api/conversations/:id/mute`                 mute or unmute push
 * - `GET    /api/conversations/:id/messages`             main-timeline page (`?before=&limit=`)
 * - `POST   /api/conversations/:id/messages`             post a message (or a thread reply)
 * - `GET    /api/conversations/:id/messages/:messageId/replies`  a thread: root + replies page
 * - `POST   /api/conversations/:id/messages/:messageId/replies/read`  move my thread read marker
 * - `PUT    /api/conversations/:id/messages/:messageId/replies/mute`  mute or unmute a thread for me
 * - `DELETE /api/conversations/:id/messages/:messageId`  hide my own message
 * - `PUT    /api/conversations/:id/messages/:messageId/reactions`  add my reaction (`{ key }`)
 * - `DELETE /api/conversations/:id/messages/:messageId/reactions`  remove my reaction (`{ key }`)
 * - `POST   /api/conversations/:id/read`                 move my read marker
 *
 * Every body and query is validated with the zod schemas from
 * `@family-ai/shared` before it reaches a service.
 */
import {
  AddMembersRequest,
  CreateGroupRequest,
  MarkReadRequest,
  MarkThreadReadRequest,
  MessagePageQuery,
  PostMessageRequest,
  SetMutedRequest,
  SetThreadMutedRequest,
  ToggleReactionRequest,
  UpdateConversationRequest,
  type ConversationListResponse,
  type DirectoryResponse,
  type ReactionsResponse,
} from "@family-ai/shared";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import {
  addMembers,
  createGroup,
  getConversationSummary,
  listConversations,
  removeMember,
  setMuted,
  updateConversation,
} from "../chat/conversations.ts";
import { loadDirectory } from "../chat/directory.ts";
import { ChatError, CHAT_ERROR_STATUS } from "../chat/errors.ts";
import { hideMessage, listMessages, listReplies, markRead, postUserMessage } from "../chat/messages.ts";
import { addReaction, removeReaction } from "../chat/reactions.ts";
import { markThreadRead, setThreadMuted } from "../chat/thread-follows.ts";
import { toChatMessage } from "../chat/serialize.ts";
import type { ChatServices } from "../chat/services.ts";
import type { Actor } from "../chat/types.ts";
import { requireMember, type AppEnv } from "./context.ts";

/** Route parameters that are ids must be UUIDs; anything else is simply "not found". */
const IdParam = z.uuid();

/** Builds the chat routes, mounted at `/api`. */
export function chatRoutes(deps: { auth: Auth; chat: ChatServices }) {
  const { chat } = deps;
  const app = new Hono<AppEnv>();
  // Applied per route (not with `use("*")`): this router is mounted at `/api`,
  // where a wildcard would also catch public routes like `/api/auth/*`.
  const member = requireMember(deps.auth, chat.db);

  // Map expected chat failures to their HTTP status. Anything else is a bug:
  // log it and answer 500 without details, like the main app.
  app.onError((error, c) => {
    if (error instanceof ChatError) {
      return c.json({ error: error.code, message: error.message }, CHAT_ERROR_STATUS[error.code]);
    }
    console.error(error);
    return c.json({ error: "internal_error" }, 500);
  });

  app.get("/directory", member, async (c) => {
    const body: DirectoryResponse = { entries: await loadDirectory(chat.db, actorOf(c).familyId) };
    return c.json(body);
  });

  app.get("/conversations", member, async (c) => {
    const body: ConversationListResponse = { conversations: await listConversations(chat.db, actorOf(c)) };
    return c.json(body);
  });

  app.post("/conversations", member, async (c) => {
    const input = CreateGroupRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    const actor = actorOf(c);
    const created = await createGroup(chat, actor, input.data);
    return c.json(await getConversationSummary(chat.db, actor, created.id), 201);
  });

  app.get("/conversations/:id", member, async (c) => {
    const id = conversationId(c);
    return c.json(await getConversationSummary(chat.db, actorOf(c), id));
  });

  app.patch("/conversations/:id", member, async (c) => {
    const id = conversationId(c);
    const input = UpdateConversationRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    const actor = actorOf(c);
    await updateConversation(chat, actor, id, input.data);
    return c.json(await getConversationSummary(chat.db, actor, id));
  });

  app.post("/conversations/:id/members", member, async (c) => {
    const id = conversationId(c);
    const input = AddMembersRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    const actor = actorOf(c);
    await addMembers(chat, actor, id, input.data.userIds);
    return c.json(await getConversationSummary(chat.db, actor, id));
  });

  app.delete("/conversations/:id/members/:userId", member, async (c) => {
    const id = conversationId(c);
    const userId = IdParam.safeParse(c.req.param("userId"));
    if (!userId.success) throw new ChatError("invalid_request", "That person is not in this conversation.");
    await removeMember(chat, actorOf(c), id, userId.data);
    return c.body(null, 204);
  });

  app.put("/conversations/:id/mute", member, async (c) => {
    const id = conversationId(c);
    const input = SetMutedRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    await setMuted(chat.db, actorOf(c), id, input.data.muted);
    return c.body(null, 204);
  });

  app.get("/conversations/:id/messages", member, async (c) => {
    const id = conversationId(c);
    const query = MessagePageQuery.safeParse(c.req.query());
    if (!query.success) return invalid(c, query.error);
    return c.json(await listMessages(chat, actorOf(c), id, query.data));
  });

  app.post("/conversations/:id/messages", member, async (c) => {
    const id = conversationId(c);
    const input = PostMessageRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    const message = await postUserMessage(chat, actorOf(c), id, input.data.body, {
      parentMessageId: input.data.parentMessageId,
    });
    return c.json(toChatMessage(message), 201);
  });

  app.get("/conversations/:id/messages/:messageId/replies", member, async (c) => {
    const id = conversationId(c);
    const rootId = IdParam.safeParse(c.req.param("messageId"));
    if (!rootId.success) throw new ChatError("not_found", "Thread not found.");
    const query = MessagePageQuery.safeParse(c.req.query());
    if (!query.success) return invalid(c, query.error);
    return c.json(await listReplies(chat, actorOf(c), id, rootId.data, query.data));
  });

  app.post("/conversations/:id/messages/:messageId/replies/read", member, async (c) => {
    const id = conversationId(c);
    const rootId = IdParam.safeParse(c.req.param("messageId"));
    if (!rootId.success) throw new ChatError("not_found", "Thread not found.");
    const input = MarkThreadReadRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    await markThreadRead(chat, actorOf(c), { conversationId: id, rootId: rootId.data }, input.data.messageId);
    return c.body(null, 204);
  });

  app.put("/conversations/:id/messages/:messageId/replies/mute", member, async (c) => {
    const id = conversationId(c);
    const rootId = IdParam.safeParse(c.req.param("messageId"));
    if (!rootId.success) throw new ChatError("not_found", "Thread not found.");
    const input = SetThreadMutedRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    return c.json(await setThreadMuted(chat, actorOf(c), { conversationId: id, rootId: rootId.data }, input.data.muted));
  });

  app.delete("/conversations/:id/messages/:messageId", member, async (c) => {
    const id = conversationId(c);
    const messageId = IdParam.safeParse(c.req.param("messageId"));
    if (!messageId.success) throw new ChatError("not_found", "Message not found.");
    const message = await hideMessage(chat, actorOf(c), id, messageId.data);
    return c.json(toChatMessage(message));
  });

  // Reactions: PUT adds and DELETE removes the caller's own reaction. Both are
  // idempotent and answer with the message's reactions after the change.
  for (const method of ["put", "delete"] as const) {
    app[method]("/conversations/:id/messages/:messageId/reactions", member, async (c) => {
      const id = conversationId(c);
      const messageId = IdParam.safeParse(c.req.param("messageId"));
      if (!messageId.success) throw new ChatError("not_found", "Message not found.");
      const input = ToggleReactionRequest.safeParse(await readJson(c));
      if (!input.success) return invalid(c, input.error);
      const change = method === "put" ? addReaction : removeReaction;
      const body: ReactionsResponse = {
        reactions: await change(chat, actorOf(c), { conversationId: id, messageId: messageId.data }, input.data.key),
      };
      return c.json(body);
    });
  }

  app.post("/conversations/:id/read", member, async (c) => {
    const id = conversationId(c);
    const input = MarkReadRequest.safeParse(await readJson(c));
    if (!input.success) return invalid(c, input.error);
    await markRead(chat, actorOf(c), id, input.data.messageId);
    return c.body(null, 204);
  });

  return app;
}

/** The signed-in member as a chat actor. Identity and family come only from the session. */
function actorOf(c: Context<AppEnv>): Actor {
  const member = c.get("member");
  return { id: member.id, familyId: member.familyId, role: member.role };
}

/** The `:id` route parameter, or a `not_found` error if it is not a UUID. */
function conversationId(c: Context<AppEnv>): string {
  const parsed = IdParam.safeParse(c.req.param("id"));
  if (!parsed.success) throw new ChatError("not_found", "Conversation not found.");
  return parsed.data;
}

/** The JSON body, or null if it is missing or malformed (zod then rejects it). */
function readJson(c: Context<AppEnv>): Promise<unknown> {
  return c.req.json().catch(() => null);
}

/** A 400 response listing zod's validation issues. */
function invalid(c: Context<AppEnv>, error: z.ZodError) {
  return c.json({ error: "invalid_request", message: "Invalid request.", issues: error.issues }, 400);
}
