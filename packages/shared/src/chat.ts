/**
 * Chat contracts shared by the server and the web app (build step 1):
 * conversations, messages, the family directory, request bodies, the
 * realtime events sent over the WebSocket, and pure helpers for @mentions.
 *
 * Mentions are stored in `messages.body` as `<@uuid>` tokens (PLAN.md §5), so
 * renaming a handle never breaks old messages. Members type `@handle`; the
 * server turns it into a token with {@link encodeMentions}, and clients turn
 * tokens back into `@handle` with {@link renderMentions} or
 * {@link splitMentions}.
 */
import { z } from "zod";
import {
  AGENT_MODES,
  ATTACHMENT_KINDS,
  CONVERSATION_KINDS,
  MENTIONED_KINDS,
  MESSAGE_STATUSES,
  ROLES,
  SENDER_KINDS,
  type MentionedKind,
} from "./enums.ts";
import { ReactionKey } from "./reactions.ts";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Longest message body a member may post, in characters (after mention encoding). */
export const MESSAGE_BODY_MAX_LENGTH = 4000;

/** Longest group title, in characters. */
export const CONVERSATION_TITLE_MAX_LENGTH = 80;

/** Most members (besides the creator) a group can be created or extended with in one request. */
export const MAX_MEMBERS_PER_REQUEST = 50;

/** Messages returned per history page when the client does not ask for a size. */
export const DEFAULT_MESSAGE_PAGE_SIZE = 50;

/** Largest history page a client may request. */
export const MAX_MESSAGE_PAGE_SIZE = 100;

/** A UUID as sent over the API (all our ids are UUIDv7). */
const Id = z.uuid();

// ---------------------------------------------------------------------------
// Family directory
// ---------------------------------------------------------------------------

/**
 * One mentionable participant of the family: a member or the family's agent.
 * The web app uses the directory to show names, autocomplete @mentions and
 * render `<@uuid>` tokens.
 */
export const DirectoryEntry = z.object({
  /** `user` for a family member, `agent` for the family's AI agent. */
  kind: z.enum(MENTIONED_KINDS),
  /** User or agent id (UUIDv7). This is the id inside `<@uuid>` mention tokens. */
  id: Id,
  /** The @handle, lowercase, unique within the family across users and agents. */
  handle: z.string(),
  /** Name shown in chat. */
  displayName: z.string(),
  /** Family role for members; null for the agent. */
  role: z.enum(ROLES).nullable(),
  /** Avatar URL, or null for the default avatar. */
  avatarUrl: z.string().nullable(),
  /**
   * False for suspended members. They stay in the directory so old messages
   * still render their name, but they cannot be mentioned or added to groups.
   */
  active: z.boolean(),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntry>;

/** Response of `GET /api/directory`: everyone in the caller's family, plus the agent. */
export const DirectoryResponse = z.object({
  /** Members (active and suspended) and the agent, in no particular order. */
  entries: z.array(DirectoryEntry),
});
export type DirectoryResponse = z.infer<typeof DirectoryResponse>;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** One @mention inside a message. */
export const Mention = z.object({
  /** Whether a member or the agent was mentioned. */
  kind: z.enum(MENTIONED_KINDS),
  /** Id of the mentioned user or agent. */
  id: Id,
});
export type Mention = z.infer<typeof Mention>;

/**
 * A file attached to a message, as sent to clients. Only attachments that
 * passed moderation (`allow` or `flag`) on visible messages are ever listed;
 * the file itself is served by `GET /api/attachments/:id`, which checks the
 * same rules again plus the caller's membership.
 */
export const MessageAttachment = z.object({
  /** Attachment id (UUIDv7). */
  id: Id,
  /** `image` (generated pictures). Speech audio is fetched separately, never listed here. */
  kind: z.enum(ATTACHMENT_KINDS),
  /** MIME type, e.g. "image/png". */
  mime: z.string(),
  /** Same-origin URL of the file, e.g. "/api/attachments/<id>". Needs the session cookie. */
  url: z.string(),
});
export type MessageAttachment = z.infer<typeof MessageAttachment>;

/**
 * One reaction on a message and everyone who added it, as sent to clients.
 * Clients must skip keys of a kind they don't know (a newer server may send
 * custom emoji), rather than fail.
 */
export const MessageReaction = z.object({
  /** What the reaction is, e.g. `{ kind: "unicode", emoji: "👍" }`. */
  key: ReactionKey,
  /** Members who added it, oldest reaction first. Never empty. */
  userIds: z.array(Id).min(1),
});
export type MessageReaction = z.infer<typeof MessageReaction>;

/**
 * What a thread root shows in the main timeline instead of its replies
 * ("3 replies · 5m ago"). Computed from VISIBLE replies only, so a pending,
 * blocked or removed reply never changes it. Null on a message without any
 * visible replies, and always null on a reply.
 */
export const ThreadSummary = z.object({
  /** Number of visible replies. At least 1. */
  replyCount: z.number().int().positive(),
  /** When the newest visible reply was sent (ISO 8601). */
  lastReplyAt: z.string(),
  /** Members who posted visible replies, in order of their first reply. */
  replierIds: z.array(Id),
  /** Whether the agent posted a visible reply (it has no user id to list). */
  agentReplied: z.boolean(),
});
export type ThreadSummary = z.infer<typeof ThreadSummary>;

/**
 * The caller's own relation to a thread they follow. Per member, so it is
 * only ever sent to that member (never in a room-wide event).
 *
 * A member follows a thread once they post its root (when the first reply
 * arrives), reply in it, or are @mentioned in a reply. A muted thread stays
 * followed but sends no push and adds nothing to unread counts.
 */
export const ThreadFollow = z.object({
  /** The thread's root message. */
  rootId: Id,
  /** Whether the member muted this thread. */
  muted: z.boolean(),
  /**
   * Visible replies from others the member hasn't read, sent since they
   * started following (and since they joined). Always 0 while muted.
   */
  unreadCount: z.number().int().nonnegative(),
});
export type ThreadFollow = z.infer<typeof ThreadFollow>;

/**
 * A message as sent to clients.
 *
 * Visibility rule for bodies: `body` is non-null ONLY when `status` is
 * `visible`. Pending, blocked and deleted messages are sent as placeholders
 * (no body, no mentions, no attachments, no reactions) so a client can never
 * show content that moderation has not cleared or that its author hid.
 */
export const ChatMessage = z.object({
  /** Message id (UUIDv7, so it also orders messages by time). */
  id: Id,
  /** Conversation the message belongs to. */
  conversationId: Id,
  /** Who wrote it: a member, the agent, or the server (`system`). */
  senderKind: z.enum(SENDER_KINDS),
  /** The member who wrote it; set if and only if `senderKind` is `user`. */
  senderUserId: Id.nullable(),
  /** The agent turn that produced it (agent replies and system notices), or null. */
  turnId: Id.nullable(),
  /**
   * Root of the reply thread this message is in, or null for a message in
   * the main timeline. Threads are one level deep: a root is always top-level.
   */
  parentMessageId: Id.nullable(),
  /** Lifecycle state; see `MESSAGE_STATUSES`. */
  status: z.enum(MESSAGE_STATUSES),
  /** Text with `<@uuid>` mention tokens, or null unless `status` is `visible`. */
  body: z.string().nullable(),
  /** Mentions in the body; empty unless `status` is `visible`. */
  mentions: z.array(Mention),
  /** Attached images (e.g. generated by the agent); empty unless `status` is `visible`. */
  attachments: z.array(MessageAttachment),
  /**
   * Reactions, ordered by when each was first added; empty unless `status`
   * is `visible`.
   */
  reactions: z.array(MessageReaction),
  /**
   * The reply thread under this message, if it has visible replies. Kept
   * even when the root itself is no longer visible (a removed root keeps
   * its thread, like Slack): it says only that replies exist, nothing of the
   * root's content.
   */
  thread: ThreadSummary.nullable(),
  /** When the message was sent (ISO 8601). */
  createdAt: z.string(),
  /** When the message was last edited (ISO 8601), or null if never. */
  editedAt: z.string().nullable(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/** Response of `GET /api/conversations/:id/messages`: one page of history. */
export const MessagePage = z.object({
  /** Messages, oldest first. */
  messages: z.array(ChatMessage),
  /** The caller's follow state for threads rooted on this page that they follow; others are absent. */
  followedThreads: z.array(ThreadFollow),
  /** Pass as `before` to load the next (older) page; null when there is no more history. */
  nextCursor: Id.nullable(),
});
export type MessagePage = z.infer<typeof MessagePage>;

/**
 * Response of `GET /api/conversations/:id/messages/:rootId/replies`: a
 * thread's root and one page of its replies.
 */
export const ThreadPage = z.object({
  /** The thread's root message (may be a placeholder if it was removed). */
  root: ChatMessage,
  /** Replies, oldest first; the newest page unless `before` was given. */
  replies: z.array(ChatMessage),
  /** The caller's follow state for this thread, or null if they don't follow it. */
  follow: ThreadFollow.nullable(),
  /** Pass as `before` to load older replies; null when there are no more. */
  nextCursor: Id.nullable(),
});
export type ThreadPage = z.infer<typeof ThreadPage>;

/** Response of `PUT` and `DELETE /api/conversations/:id/messages/:messageId/reactions`. */
export const ReactionsResponse = z.object({
  /** The message's reactions after the change, as in {@link ChatMessage}. */
  reactions: z.array(MessageReaction),
});
export type ReactionsResponse = z.infer<typeof ReactionsResponse>;

/** Query of `GET /api/conversations/:id/messages`. */
export const MessagePageQuery = z.object({
  /** Return messages strictly older than this message id. Omit for the newest page. */
  before: Id.optional(),
  /** Page size, 1–{@link MAX_MESSAGE_PAGE_SIZE}. */
  limit: z.coerce.number().int().min(1).max(MAX_MESSAGE_PAGE_SIZE).default(DEFAULT_MESSAGE_PAGE_SIZE),
});
export type MessagePageQuery = z.infer<typeof MessagePageQuery>;

/** Body of `POST /api/conversations/:id/messages`. */
export const PostMessageRequest = z.object({
  /**
   * The text as typed, with `@handle` mentions. The server resolves handles
   * to `<@uuid>` tokens itself; tokens sent by the client are re-checked
   * against the family directory, never trusted.
   */
  body: z.string().trim().min(1).max(MESSAGE_BODY_MAX_LENGTH),
  /**
   * To reply in a thread: the thread's root, a visible, top-level member or
   * agent message in this conversation. Omit to post in the main timeline.
   */
  parentMessageId: Id.optional(),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;

/** Body of `POST /api/conversations/:id/messages/:rootId/replies/read`. */
export const MarkThreadReadRequest = z.object({
  /** Newest reply in this thread the member has now seen. The marker only ever moves forward. */
  messageId: Id,
});
export type MarkThreadReadRequest = z.infer<typeof MarkThreadReadRequest>;

/** Body of `PUT /api/conversations/:id/messages/:rootId/replies/mute`. */
export const SetThreadMutedRequest = z.object({
  /** True to silence the thread (no push, no unread); false to follow it normally. */
  muted: z.boolean(),
});
export type SetThreadMutedRequest = z.infer<typeof SetThreadMutedRequest>;

/** Body of `POST /api/conversations/:id/read`. */
export const MarkReadRequest = z.object({
  /**
   * Newest main-timeline message the member has now seen (never a thread
   * reply). The read marker only ever moves forward.
   */
  messageId: Id,
});
export type MarkReadRequest = z.infer<typeof MarkReadRequest>;

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

/** A conversation as listed for one member (per-member fields: unread count, muted). */
export const ConversationSummary = z.object({
  /** Conversation id (UUIDv7). */
  id: Id,
  /** `group` or `agent_dm` (the member's private chat with the agent). */
  kind: z.enum(CONVERSATION_KINDS),
  /** Group title; null for agent DMs, which show the agent's name. */
  title: z.string().nullable(),
  /** In groups: whether the agent replies only when @mentioned, or always. Agent DMs always reply. */
  agentMode: z.enum(AGENT_MODES),
  /** Ids of the current human members (the agent is implicit and not listed). */
  memberIds: z.array(Id),
  /** Member who created the conversation; for an agent DM, its owner. Null if that account is gone. */
  createdBy: Id.nullable(),
  /**
   * Time of the newest message (ISO 8601), or the creation time while the
   * conversation is empty. Sorts the list.
   */
  lastMessageAt: z.string(),
  /** Newest message, for the list preview (a placeholder if not visible), or null if empty. */
  lastMessage: ChatMessage.nullable(),
  /** Visible messages from others newer than the caller's read marker (and since they joined). */
  unreadCount: z.number().int().nonnegative(),
  /** Whether the caller muted push notifications for this conversation. */
  muted: z.boolean(),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

/** Response of `GET /api/conversations`: the caller's agent DM first, then by latest activity. */
export const ConversationListResponse = z.object({
  /** The caller's current conversations. */
  conversations: z.array(ConversationSummary),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponse>;

/** A group title: trimmed, 1–{@link CONVERSATION_TITLE_MAX_LENGTH} characters. */
export const ConversationTitle = z.string().trim().min(1).max(CONVERSATION_TITLE_MAX_LENGTH);

/** Body of `POST /api/conversations`: create a group. The creator always becomes a member. */
export const CreateGroupRequest = z.object({
  /** Group title shown in the conversation list. */
  title: ConversationTitle,
  /** Other family members to add. Must be active members of the caller's family. */
  memberIds: z.array(Id).max(MAX_MEMBERS_PER_REQUEST).default([]),
  /** Whether the agent replies only when @mentioned (default) or to every message. */
  agentMode: z.enum(AGENT_MODES).default("mention"),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequest>;

/** Body of `PATCH /api/conversations/:id`: rename a group or change its agent mode. */
export const UpdateConversationRequest = z
  .object({
    /** New group title. */
    title: ConversationTitle.optional(),
    /** New agent mode. */
    agentMode: z.enum(AGENT_MODES).optional(),
  })
  .refine((v) => v.title !== undefined || v.agentMode !== undefined, "Nothing to update.");
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequest>;

/** Body of `POST /api/conversations/:id/members`: add members to a group. */
export const AddMembersRequest = z.object({
  /** Family members to add. Already-current members are ignored. */
  userIds: z.array(Id).min(1).max(MAX_MEMBERS_PER_REQUEST),
});
export type AddMembersRequest = z.infer<typeof AddMembersRequest>;

/** Body of `PUT /api/conversations/:id/mute`. */
export const SetMutedRequest = z.object({
  /** True to stop push notifications for this conversation on all the caller's devices. */
  muted: z.boolean(),
});
export type SetMutedRequest = z.infer<typeof SetMutedRequest>;

// ---------------------------------------------------------------------------
// Web push
// ---------------------------------------------------------------------------

/** Response of `GET /api/push/key` (404 `push_disabled` when the server has no VAPID keys). */
export const PushKeyResponse = z.object({
  /** VAPID public key (base64url), passed to `pushManager.subscribe` as `applicationServerKey`. */
  publicKey: z.string(),
});
export type PushKeyResponse = z.infer<typeof PushKeyResponse>;

/** Body of `POST /api/push/subscriptions`: the browser's `PushSubscription.toJSON()`. */
export const PushSubscribeRequest = z.object({
  /** Push service URL for this device. Must be HTTPS. */
  endpoint: z.url({ protocol: /^https$/ }).max(2048),
  /** Encryption keys issued by the browser. */
  keys: z.object({
    /** Device public key (base64url). */
    p256dh: z.string().min(1).max(256),
    /** Device auth secret (base64url). */
    auth: z.string().min(1).max(256),
  }),
});
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequest>;

/** Body of `DELETE /api/push/subscriptions`. */
export const PushUnsubscribeRequest = z.object({
  /** Endpoint of the subscription to remove. Only the caller's own subscriptions are removed. */
  endpoint: z.string().min(1).max(2048),
});
export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequest>;

/** JSON payload of a web push notification, read by the service worker. */
export const PushPayload = z.object({
  /** Notification title, e.g. "Mom in Dinner plans". */
  title: z.string(),
  /** Notification text: the message with mentions rendered, truncated. */
  body: z.string(),
  /** App path to open when tapped, e.g. "/c/<conversationId>", or "/c/<conversationId>?thread=<rootId>" for a reply. */
  url: z.string(),
  /** Conversation id, used as the notification tag so one conversation shows one notification. */
  conversationId: Id,
});
export type PushPayload = z.infer<typeof PushPayload>;

// ---------------------------------------------------------------------------
// Realtime (WebSocket at /api/ws)
// ---------------------------------------------------------------------------

/**
 * Events the server pushes over the WebSocket. Every event is sent only to
 * current members of the conversation it concerns (or to one user).
 */
export const RealtimeEvent = z.discriminatedUnion("type", [
  z.object({
    /** Sent once after the socket is authenticated. */
    type: z.literal("hello"),
    /** The signed-in member this socket belongs to. */
    userId: Id,
  }),
  z.object({
    /** A new message (possibly a pending placeholder for an agent reply). */
    type: z.literal("message.created"),
    /** The message, with the body hidden unless visible. */
    message: ChatMessage,
  }),
  z.object({
    /** A message changed: status (pending → visible or blocked, or deleted) or body. */
    type: z.literal("message.updated"),
    /** The message as it now is, with the body hidden unless visible. */
    message: ChatMessage,
  }),
  z.object({
    /**
     * A chunk of an agent reply being streamed. Only sent when the room's
     * policy allows streaming; the final text always follows in
     * `message.updated`, which replaces whatever the client assembled.
     */
    type: z.literal("message.delta"),
    /** Conversation of the message. */
    conversationId: Id,
    /** The pending agent message being generated. */
    messageId: Id,
    /** Text to append to what the client has so far. */
    delta: z.string(),
  }),
  z.object({
    /** The agent started or stopped working on a reply. */
    type: z.literal("agent.typing"),
    /** Conversation the agent is replying in. */
    conversationId: Id,
    /**
     * Root of the reply thread the agent is answering in, or null when it
     * answers in the main timeline (PLAN.md §11: it replies where it was asked).
     */
    parentMessageId: Id.nullable(),
    /** True while the agent is working; false when it finishes or gives up. */
    typing: z.boolean(),
  }),
  z.object({
    /**
     * Conversation details or membership changed (or the conversation was
     * created). Clients refetch `GET /api/conversations/:id`; a 404 means the
     * receiver is no longer a member.
     */
    type: z.literal("conversation.updated"),
    /** The conversation that changed. */
    conversationId: Id,
  }),
  z.object({
    /**
     * A message's reactions changed (someone added or removed one). Carries
     * the full list, so applying it is idempotent and clients can't drift.
     * Only sent for visible messages.
     */
    type: z.literal("reaction.changed"),
    /** Conversation of the message. */
    conversationId: Id,
    /** The message whose reactions changed. */
    messageId: Id,
    /** All of the message's reactions now, as in {@link ChatMessage}. */
    reactions: z.array(MessageReaction),
  }),
  z.object({
    /**
     * A thread's summary changed: a reply became visible, or a reply was
     * removed or withheld. Sent alongside the reply's own `message.created`
     * or `message.updated`.
     */
    type: z.literal("thread.updated"),
    /** Conversation of the thread. */
    conversationId: Id,
    /** The thread's root message. */
    rootId: Id,
    /** The new summary, or null when no visible replies are left. */
    thread: ThreadSummary.nullable(),
  }),
  z.object({
    /**
     * The member's read marker in a thread moved forward. Sent only to that
     * member's own devices, to sync unread counts.
     */
    type: z.literal("thread.read"),
    /** Conversation of the thread. */
    conversationId: Id,
    /** The thread's root message. */
    rootId: Id,
    /** Their new read marker in the thread (a reply id). */
    messageId: Id,
  }),
  z.object({
    /** A member's read marker moved forward (syncs unread counts across their devices). */
    type: z.literal("read"),
    /** Conversation that was read. */
    conversationId: Id,
    /** Member who read it. */
    userId: Id,
    /** Their new read marker. */
    messageId: Id,
  }),
]);
export type RealtimeEvent = z.infer<typeof RealtimeEvent>;

/** Messages a client may send over the WebSocket. Anything else is ignored. */
export const ClientRealtimeMessage = z.discriminatedUnion("type", [
  z.object({
    /**
     * Which conversation this device has open and in the foreground (null for
     * none). The server skips push notifications for a conversation the
     * member is looking at right now.
     */
    type: z.literal("viewing"),
    /** Open conversation id, or null when none is open or the app is in the background. */
    conversationId: Id.nullable(),
  }),
]);
export type ClientRealtimeMessage = z.infer<typeof ClientRealtimeMessage>;

// ---------------------------------------------------------------------------
// Mention helpers (pure; used by both server and client)
// ---------------------------------------------------------------------------

/** The minimum a mention helper needs to know about a directory entry. */
export type MentionTarget = Pick<DirectoryEntry, "kind" | "id" | "handle"> & {
  /** Inactive (suspended) entries render but are never turned into new mentions. */
  active?: boolean;
};

/** Matches one stored mention token, `<@uuid>`; group 1 is the id. */
const MENTION_TOKEN = /<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>/g;

/**
 * Matches a typed `@handle` that is not part of a word or email address
 * (preceded by start of text or a non-word, non-@ character). Group 1 is the
 * prefix, group 2 the handle. Case-insensitive; handles are lowercase.
 */
const TYPED_MENTION = /(^|[^\w@])@([A-Za-z][A-Za-z0-9_]{0,19})(?![A-Za-z0-9_])/g;

/** Builds the stored token for a mention of `id`. */
export function mentionToken(id: string): string {
  return `<@${id.toLowerCase()}>`;
}

/**
 * Turns typed text into a stored message body.
 *
 * 1. Any `<@uuid>` token already in the text is checked against the
 *    directory: known ids are kept, unknown ones are rendered as plain
 *    `@unknown`, so a client can never smuggle in a mention of someone
 *    outside the family.
 * 2. Every `@handle` naming an active directory entry becomes `<@uuid>`.
 *    Unknown handles stay as plain text.
 *
 * @param text The text as typed (may already contain tokens).
 * @param directory Everyone who may be mentioned in this family.
 * @returns The body to store and the distinct mentions it contains, in order of first appearance.
 */
export function encodeMentions(
  text: string,
  directory: readonly MentionTarget[],
): { body: string; mentions: Mention[] } {
  const byHandle = new Map(
    directory.filter((e) => e.active !== false).map((e) => [e.handle.toLowerCase(), e] as const),
  );
  // "?" is not a valid handle start, so an unknown token can never turn into a real mention below.
  const plain = renderMentions(text, directory, "?");
  const body = plain.replace(TYPED_MENTION, (whole, prefix: string, handle: string) => {
    const target = byHandle.get(handle.toLowerCase());
    return target ? `${prefix}${mentionToken(target.id)}` : whole;
  });
  return { body, mentions: extractMentions(body, directory) };
}

/**
 * Lists the distinct ids mentioned in a stored body, in order of first appearance.
 *
 * @param body A stored message body with `<@uuid>` tokens.
 */
export function extractMentionIds(body: string): string[] {
  const ids: string[] = [];
  for (const match of body.matchAll(MENTION_TOKEN)) {
    const id = match[1]!.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Lists the distinct mentions in a stored body that resolve to a directory
 * entry, with their kind. Tokens for unknown ids are skipped.
 */
export function extractMentions(body: string, directory: readonly MentionTarget[]): Mention[] {
  const byId = new Map(directory.map((e) => [e.id.toLowerCase(), e] as const));
  const mentions: Mention[] = [];
  for (const id of extractMentionIds(body)) {
    const target = byId.get(id);
    if (target) mentions.push({ kind: target.kind as MentionedKind, id: target.id });
  }
  return mentions;
}

/**
 * Renders stored tokens back to `@handle` for display or notifications.
 *
 * @param body A stored body with `<@uuid>` tokens.
 * @param directory Entries to resolve ids with.
 * @param unknownLabel What to show after "@" for ids not in the directory.
 */
export function renderMentions(
  body: string,
  directory: readonly MentionTarget[],
  unknownLabel = "unknown",
): string {
  const byId = new Map(directory.map((e) => [e.id.toLowerCase(), e] as const));
  return body.replace(
    MENTION_TOKEN,
    (_whole, id: string) => `@${byId.get(id.toLowerCase())?.handle ?? unknownLabel}`,
  );
}

/** A piece of a message body: plain text, or a mention to highlight. */
export type BodySegment =
  | {
      /** Plain text. */
      kind: "text";
      /** The text. */
      text: string;
    }
  | {
      /** A mention token. */
      kind: "mention";
      /** Mentioned id. */
      id: string;
      /** Directory entry for that id, or null if unknown. */
      target: MentionTarget | null;
    };

/**
 * Splits a stored body into text and mention segments, so a UI can style
 * mentions without parsing tokens itself.
 */
export function splitMentions(body: string, directory: readonly MentionTarget[]): BodySegment[] {
  const byId = new Map(directory.map((e) => [e.id.toLowerCase(), e] as const));
  const segments: BodySegment[] = [];
  let last = 0;
  for (const match of body.matchAll(MENTION_TOKEN)) {
    const start = match.index;
    if (start > last) segments.push({ kind: "text", text: body.slice(last, start) });
    const id = match[1]!.toLowerCase();
    segments.push({ kind: "mention", id, target: byId.get(id) ?? null });
    last = start + match[0].length;
  }
  if (last < body.length) segments.push({ kind: "text", text: body.slice(last) });
  return segments;
}
