/**
 * The messages of one conversation: grouped by sender, with day separators,
 * distinct styling for the agent, placeholders for messages without a body
 * (pending, blocked, removed), a live streamed agent reply, a typing
 * indicator, reaction chips, and this device's not-yet-confirmed sends.
 *
 * Long-pressing a visible message on a touch screen opens its action sheet
 * (reactions, reply in thread, remove). With a mouse, the row under each
 * message has an always-visible add-reaction button (emoji popover) plus
 * reply and remove buttons, as in Slack on desktop. In the main timeline, a message with replies shows a link
 * to its thread (PLAN.md §11); the list itself never shows replies inline.
 */
import type { ChatMessage, DirectoryEntry, ReactionKey, ThreadFollow, ThreadSummary } from "@family-ai/shared";
import { AlertCircle, BellOff, ChevronRight, ShieldAlert } from "lucide-react";
import { useState, type KeyboardEvent, type MouseEvent } from "react";
import type { OutgoingMessage } from "../lib/chat-store.ts";
import { cn, formatListTime } from "../lib/utils.ts";
import { AttachmentImages, SpeakButton } from "./MessageAttachments.tsx";
import { useLongPress } from "../lib/use-long-press.ts";
import { confirmRemoval, MessageActions } from "./MessageActions.tsx";
import { MessageBody } from "./MessageBody.tsx";
import { ReactionChips } from "./ReactionChips.tsx";
import { ReactionPopover } from "./ReactionPopover.tsx";
import { Avatar } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";

/** Consecutive messages from one sender within this many ms share one header. */
const GROUP_WINDOW_MS = 5 * 60_000;

/** Props for {@link MessageList}. */
export type MessageListProps = {
  /** Confirmed messages, oldest first. */
  messages: readonly ChatMessage[];
  /** This device's messages still being sent. */
  outbox: readonly OutgoingMessage[];
  /** Streamed agent text by pending message id. */
  streams: Readonly<Record<string, string>>;
  /** Whether the agent is working on a reply here. */
  agentTyping: boolean;
  /** Group chats show sender names and avatars; agent DMs don't need them for the member. */
  isGroup: boolean;
  /** Family directory, for names and mentions. */
  directory: readonly DirectoryEntry[];
  /** Directory by id. */
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  /** The signed-in member's id. */
  meId: string;
  /** Hides one of my messages. */
  onHide: (messageId: string) => void;
  /** Adds (`add = true`) or removes my reaction on a message. */
  onReact: (messageId: string, key: ReactionKey, add: boolean) => void;
  /**
   * Opens a message's reply thread. Given in the main timeline only: it adds
   * thread links under roots and "Reply in thread" to the action sheet. A
   * thread's own screen omits it, because threads are one level deep.
   */
  onOpenThread?: ((rootId: string) => void) | undefined;
  /** My follow state by root id, for unread and muted marks on thread links. */
  follows?: Readonly<Record<string, ThreadFollow>> | undefined;
  /** Retries a failed send. */
  onRetry: (tempId: string) => void;
  /** Discards a failed send. */
  onDiscard: (tempId: string) => void;
};

/** Renders the message timeline. */
export function MessageList(props: MessageListProps) {
  const agent = props.directory.find((e) => e.kind === "agent");
  /** The message whose action sheet is open. */
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const actionsMessage = props.messages.find((m) => m.id === actionsFor && hasActions(m));
  /** The desktop emoji popover: which message it is for and where its button is. */
  const [pickerFor, setPickerFor] = useState<{ messageId: string; anchor: DOMRect } | null>(null);
  const pickerMessage = props.messages.find((m) => m.id === pickerFor?.messageId && hasActions(m));
  const hasPendingAgent = props.messages.some((m) => m.status === "pending" && m.senderKind === "agent");

  return (
    <div className="flex flex-col gap-0.5 px-3 py-3">
      {props.messages.map((message, index) => {
        const previous = props.messages[index - 1];
        const newDay = !previous || dayOf(previous.createdAt) !== dayOf(message.createdAt);
        const continues =
          !newDay &&
          previous !== undefined &&
          previous.senderKind === message.senderKind &&
          previous.senderUserId === message.senderUserId &&
          Date.parse(message.createdAt) - Date.parse(previous.createdAt) < GROUP_WINDOW_MS;
        const sender =
          message.senderKind === "agent"
            ? agent
            : message.senderUserId
              ? props.directoryIndex.get(message.senderUserId)
              : undefined;
        return (
          <div key={message.id}>
            {newDay && <DaySeparator iso={message.createdAt} />}
            <MessageRow
              message={message}
              sender={sender}
              showHeader={!continues}
              isGroup={props.isGroup}
              mine={message.senderUserId === props.meId}
              stream={props.streams[message.id]}
              directory={props.directory}
              directoryIndex={props.directoryIndex}
              meId={props.meId}
              onOpenActions={() => setActionsFor(message.id)}
              onAddReaction={(button) =>
                // Touch screens use the sheet's emoji row; a mouse gets the popover next to the button.
                window.matchMedia("(pointer: coarse)").matches
                  ? setActionsFor(message.id)
                  : setPickerFor({ messageId: message.id, anchor: button.getBoundingClientRect() })
              }
              onReact={(key, add) => props.onReact(message.id, key, add)}
              onReply={
                props.onOpenThread && message.parentMessageId === null ? () => props.onOpenThread?.(message.id) : undefined
              }
              onRemove={
                message.senderUserId === props.meId
                  ? () => {
                      if (confirmRemoval()) props.onHide(message.id);
                    }
                  : undefined
              }
            />
            {props.onOpenThread && message.thread && (
              <ThreadLink
                thread={message.thread}
                follow={props.follows?.[message.id]}
                mine={message.senderUserId === props.meId}
                showsAvatars={message.senderUserId !== props.meId && (props.isGroup || message.senderKind === "agent")}
                agent={agent}
                directoryIndex={props.directoryIndex}
                onOpen={() => props.onOpenThread?.(message.id)}
              />
            )}
          </div>
        );
      })}

      {props.outbox.map((outgoing) => (
        <div key={outgoing.tempId} className="mt-1 flex flex-col items-end">
          <div className={cn("max-w-[80%] rounded-2xl rounded-br-md px-3.5 py-2 text-white", outgoing.failed ? "bg-red-500" : "bg-indigo-400")}>
            {/* `wrap-anywhere` for the same reason as in MessageBody: long strings must not widen the bubble. */}
            <span className="wrap-anywhere whitespace-pre-wrap">{outgoing.body}</span>
          </div>
          {outgoing.failed ? (
            <div className="mt-1 flex items-center gap-1 text-sm text-red-600">
              <AlertCircle className="size-4" /> Not sent
              <Button variant="link" size="sm" onClick={() => props.onRetry(outgoing.tempId)}>
                Retry
              </Button>
              <Button variant="link" size="sm" className="text-neutral-500" onClick={() => props.onDiscard(outgoing.tempId)}>
                Discard
              </Button>
            </div>
          ) : (
            <span className="mt-0.5 text-xs text-neutral-400">Sending…</span>
          )}
        </div>
      ))}

      {props.agentTyping && !hasPendingAgent && (
        <div className="mt-2 flex items-end gap-2">
          <Avatar entry={agent} size="sm" />
          <TypingBubble label={`${agent?.displayName ?? "Assistant"} is thinking`} />
        </div>
      )}

      {pickerFor && pickerMessage && (
        <ReactionPopover
          anchor={pickerFor.anchor}
          reactions={pickerMessage.reactions}
          meId={props.meId}
          onReact={(key, add) => props.onReact(pickerMessage.id, key, add)}
          onClose={() => setPickerFor(null)}
        />
      )}

      {actionsMessage && (
        <MessageActions
          message={actionsMessage}
          meId={props.meId}
          onReact={(key, add) => props.onReact(actionsMessage.id, key, add)}
          onReply={
            // Only top-level member and agent messages can start a thread.
            props.onOpenThread && actionsMessage.parentMessageId === null
              ? () => props.onOpenThread?.(actionsMessage.id)
              : undefined
          }
          onRemove={actionsMessage.senderUserId === props.meId ? () => props.onHide(actionsMessage.id) : undefined}
          onClose={() => setActionsFor(null)}
        />
      )}
    </div>
  );
}

/**
 * Whether a message has an action sheet: visible member and agent messages.
 * System notices and placeholders (pending, withheld, removed) have nothing
 * to react to.
 */
function hasActions(message: ChatMessage): boolean {
  return message.status === "visible" && message.senderKind !== "system";
}

/** Most replier avatars shown on a thread link. */
const MAX_THREAD_AVATARS = 3;

/**
 * The link under a root message: who replied, how many replies, when the
 * last one came, and whether there are replies I haven't read. Shown for
 * removed roots too, since their thread stays readable.
 */
function ThreadLink(props: {
  thread: ThreadSummary;
  follow: ThreadFollow | undefined;
  /** Right-align under my own messages. */
  mine: boolean;
  /** Indent past the avatar column, as the message above is. */
  showsAvatars: boolean;
  agent: DirectoryEntry | undefined;
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  onOpen: () => void;
}) {
  const { thread, follow } = props;
  const repliers = [
    ...(thread.agentReplied && props.agent ? [props.agent] : []),
    ...thread.replierIds.map((id) => props.directoryIndex.get(id)).filter((e): e is DirectoryEntry => e !== undefined),
  ].slice(0, MAX_THREAD_AVATARS);
  const unread = follow && !follow.muted ? follow.unreadCount : 0;
  const count = `${thread.replyCount} ${thread.replyCount === 1 ? "reply" : "replies"}`;
  return (
    <div className={cn("mt-1 flex", props.mine ? "justify-end" : props.showsAvatars && "pl-9")}>
      <button
        type="button"
        onClick={props.onOpen}
        aria-label={`${count}${unread > 0 ? `, ${unread} new` : ""}. Open thread.`}
        className="flex min-h-9 max-w-[80%] items-center gap-2 rounded-xl px-2 text-sm active:bg-neutral-100"
      >
        <span className="flex -space-x-1.5" aria-hidden>
          {repliers.map((entry) => (
            <Avatar key={entry.id} entry={entry} size="sm" className="size-5 text-[10px] ring-2 ring-white" />
          ))}
        </span>
        <span className="font-medium text-indigo-600">{count}</span>
        {unread > 0 && (
          <span className="rounded-full bg-indigo-600 px-1.5 text-xs font-semibold text-white">{unread > 99 ? "99+" : unread} new</span>
        )}
        <span className="truncate text-xs text-neutral-400">{formatListTime(thread.lastReplyAt)}</span>
        {follow?.muted && <BellOff className="size-3.5 shrink-0 text-neutral-400" aria-label="Muted" />}
        <ChevronRight className="size-4 shrink-0 text-neutral-400" aria-hidden />
      </button>
    </div>
  );
}

/** One message with optional sender header. */
function MessageRow(props: {
  message: ChatMessage;
  sender: DirectoryEntry | undefined;
  showHeader: boolean;
  isGroup: boolean;
  mine: boolean;
  stream: string | undefined;
  directory: readonly DirectoryEntry[];
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  meId: string;
  /** Opens the touch action sheet (long press, or keyboard / screen-reader activation). */
  onOpenActions: () => void;
  /** The add-reaction button was pressed; receives the button for popover anchoring. */
  onAddReaction: (button: HTMLElement) => void;
  onReact: (key: ReactionKey, add: boolean) => void;
  /** Opens this message's thread (desktop button); omitted where it can't start one. */
  onReply?: (() => void) | undefined;
  /** Removes this message after confirmation (desktop button); only for my own messages. */
  onRemove?: (() => void) | undefined;
}) {
  const { message, mine } = props;
  const longPress = useLongPress(props.onOpenActions);

  if (message.senderKind === "system") {
    return (
      <p className="my-2 px-6 text-center text-sm text-neutral-500">
        {message.body !== null ? <MessageBody body={message.body} directory={props.directory} meId={props.meId} /> : placeholderText(message)}
      </p>
    );
  }

  const isAgent = message.senderKind === "agent";
  const showName = props.showHeader && !mine && (props.isGroup || isAgent);
  const showAvatar = !mine && (props.isGroup || isAgent);

  return (
    <div className={cn("flex items-end gap-2", props.showHeader ? "mt-2" : "mt-0.5", mine && "flex-row-reverse")}>
      {showAvatar && (
        <div className="w-7 shrink-0">{props.showHeader && <Avatar entry={props.sender} size="sm" />}</div>
      )}
      {/* min-w-0 lets this column shrink below its content's width; the
          bubble's max-w-full then keeps it inside the 80% column. */}
      <div className={cn("flex min-w-0 max-w-[80%] flex-col", mine ? "items-end" : "items-start")}>
        {showName && (
          <span className={cn("mb-0.5 px-1 text-xs font-medium", isAgent ? "text-violet-700" : "text-neutral-500")}>
            {props.sender?.displayName ?? "Someone"}
          </span>
        )}
        <div
          // Visible messages open the action sheet on a long press (touch). A div,
          // not a button, because bodies contain links, which can't be nested in a button.
          {...(hasActions(message)
            ? {
                ...longPress,
                role: "button",
                tabIndex: 0,
                "aria-haspopup": "dialog" as const,
                onClick: (event: MouseEvent<HTMLDivElement>) => {
                  // A real tap or mouse click does nothing (`detail` > 0); only keyboard or
                  // screen-reader activation (`detail` 0) opens the sheet, so they can still react.
                  if (event.detail > 0 || (event.target as HTMLElement).closest("a")) return;
                  props.onOpenActions();
                },
                onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  props.onOpenActions();
                },
              }
            : {})}
          className={cn(
            "max-w-full rounded-2xl px-3.5 py-2 text-left text-base select-text",
            // On touch, a long press must open the sheet, not start text selection or iOS's link preview.
            hasActions(message) && "pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
            mine && "rounded-br-md bg-indigo-600 text-white",
            !mine && isAgent && "rounded-bl-md border border-violet-200 bg-violet-50 text-neutral-900",
            !mine && !isAgent && "rounded-bl-md bg-neutral-100 text-neutral-900",
            message.status !== "visible" && "bg-transparent text-neutral-500 italic border border-dashed border-neutral-300",
          )}
        >
          <Content message={message} stream={props.stream} directory={props.directory} meId={props.meId} mine={mine} />
        </div>
        {message.status === "visible" && <AttachmentImages attachments={message.attachments ?? []} alignEnd={mine} />}
        {isAgent && message.status === "visible" && message.body && <SpeakButton messageId={message.id} />}
        {message.status === "visible" && (
          <ReactionChips
            reactions={message.reactions}
            meId={props.meId}
            directoryIndex={props.directoryIndex}
            alignEnd={mine}
            onToggle={props.onReact}
            onAdd={props.onAddReaction}
            onReply={props.onReply}
            onRemove={props.onRemove}
          />
        )}
      </div>
    </div>
  );
}

/** The inside of a bubble: body, streamed text, or a placeholder. */
function Content(props: {
  message: ChatMessage;
  stream: string | undefined;
  directory: readonly DirectoryEntry[];
  meId: string;
  mine: boolean;
}) {
  const { message } = props;
  if (message.status === "visible" && message.body !== null) {
    return <MessageBody body={message.body} directory={props.directory} meId={props.meId} inverted={props.mine} />;
  }
  if (message.status === "pending") {
    // A streamed reply (only sent when the room allows streaming) shows as it arrives.
    if (props.stream) {
      return (
        <span className="not-italic text-neutral-900">
          <MessageBody body={props.stream} directory={props.directory} meId={props.meId} />
          <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-violet-400 align-middle" aria-hidden />
        </span>
      );
    }
    return <Dots label="Writing a reply" />;
  }
  return (
    <span className="flex items-center gap-1.5">
      {message.status === "blocked" && <ShieldAlert className="size-4" aria-hidden />}
      {placeholderText(message)}
    </span>
  );
}

/** Text shown instead of a body the member may not see. */
function placeholderText(message: ChatMessage): string {
  if (message.status === "deleted") return "Message removed";
  if (message.status === "blocked") return "This message was withheld";
  return "…";
}

/** A bubble with animated dots (agent working). */
function TypingBubble(props: { label: string }) {
  return (
    <div className="rounded-2xl rounded-bl-md border border-violet-200 bg-violet-50 px-3.5 py-3">
      <Dots label={props.label} />
    </div>
  );
}

/** Three bouncing dots with an accessible label. */
function Dots(props: { label: string }) {
  return (
    <span className="flex items-center gap-1 py-1" role="status" aria-label={props.label}>
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="size-2 animate-bounce rounded-full bg-violet-400"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

/** Centered date label between days. */
function DaySeparator(props: { iso: string }) {
  const date = new Date(props.iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const label =
    date.toDateString() === today.toDateString()
      ? "Today"
      : date.toDateString() === yesterday.toDateString()
        ? "Yesterday"
        : date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  return <p className="my-3 text-center text-xs font-medium text-neutral-400">{label}</p>;
}

/** Local calendar day of a timestamp, for day separators. */
function dayOf(iso: string): string {
  return new Date(iso).toDateString();
}
