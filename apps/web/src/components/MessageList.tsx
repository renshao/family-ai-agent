/**
 * The messages of one conversation: grouped by sender, with day separators,
 * distinct styling for the agent, placeholders for messages without a body
 * (pending, blocked, removed), a live streamed agent reply, a typing
 * indicator, reaction chips, and this device's not-yet-confirmed sends.
 *
 * Tapping a visible message opens its action sheet (reactions, remove).
 */
import type { ChatMessage, DirectoryEntry, ReactionKey } from "@family-ai/shared";
import { AlertCircle, ShieldAlert } from "lucide-react";
import { useState, type KeyboardEvent, type MouseEvent } from "react";
import type { OutgoingMessage } from "../lib/chat-store.ts";
import { cn } from "../lib/utils.ts";
import { AttachmentImages, SpeakButton } from "./MessageAttachments.tsx";
import { MessageActions } from "./MessageActions.tsx";
import { MessageBody } from "./MessageBody.tsx";
import { ReactionChips } from "./ReactionChips.tsx";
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
              onReact={(key, add) => props.onReact(message.id, key, add)}
            />
          </div>
        );
      })}

      {props.outbox.map((outgoing) => (
        <div key={outgoing.tempId} className="mt-1 flex flex-col items-end">
          <div className={cn("max-w-[80%] rounded-2xl rounded-br-md px-3.5 py-2 text-white", outgoing.failed ? "bg-red-500" : "bg-indigo-400")}>
            <span className="break-words whitespace-pre-wrap">{outgoing.body}</span>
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

      {actionsMessage && (
        <MessageActions
          message={actionsMessage}
          meId={props.meId}
          onReact={(key, add) => props.onReact(actionsMessage.id, key, add)}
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
  onOpenActions: () => void;
  onReact: (key: ReactionKey, add: boolean) => void;
}) {
  const { message, mine } = props;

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
      <div className={cn("flex max-w-[80%] flex-col", mine ? "items-end" : "items-start")}>
        {showName && (
          <span className={cn("mb-0.5 px-1 text-xs font-medium", isAgent ? "text-violet-700" : "text-neutral-500")}>
            {props.sender?.displayName ?? "Someone"}
          </span>
        )}
        <div
          // Visible messages open the action sheet. A div, not a button, because
          // bodies contain links, which can't be nested in a button.
          {...(hasActions(message)
            ? {
                role: "button",
                tabIndex: 0,
                "aria-haspopup": "dialog" as const,
                onClick: (event: MouseEvent<HTMLDivElement>) => {
                  // Tapping a link follows it instead.
                  if ((event.target as HTMLElement).closest("a")) return;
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
            "rounded-2xl px-3.5 py-2 text-left text-base select-text",
            hasActions(message) && "cursor-pointer",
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
