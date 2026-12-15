/**
 * The member's conversations, with their private agent chat pinned at the top,
 * unread badges, and buttons for a new group and settings. It is the home screen
 * on phones and the permanent left sidebar on wide windows (see `SplitLayout`).
 */
import { renderMentions, type ChatMessage, type ConversationSummary, type DirectoryEntry } from "@family-ai/shared";
import { BellOff, Plus, Settings, ShieldCheck } from "lucide-react";
import { useMemo } from "react";
import { Link, useMatch } from "react-router";
import { SetupBanner } from "../components/Banners.tsx";
import { Screen } from "../components/Screen.tsx";
import { Avatar } from "../components/ui/avatar.tsx";
import { buttonVariants } from "../components/ui/button.tsx";
import { conversationTitle, useAgent, useChat, useDirectoryIndex } from "../lib/chat-context.tsx";
import { cn, formatListTime } from "../lib/utils.ts";

/** The conversation list screen. */
export function ConversationListPage() {
  const conversations = useChat((s) => s.conversations);
  const loaded = useChat((s) => s.conversationsLoaded);
  const connection = useChat((s) => s.connection);
  const directory = useChat((s) => s.directory);
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();
  const meId = useChat((s) => s.me.id);
  const role = useChat((s) => s.me.role);

  // Agent DM first, then most recent activity (same order as the server).
  const sorted = useMemo(
    () =>
      Object.values(conversations).sort((a, b) =>
        a.kind !== b.kind ? (a.kind === "agent_dm" ? -1 : 1) : b.lastMessageAt.localeCompare(a.lastMessageAt),
      ),
    [conversations],
  );

  return (
    <Screen
      title={
        <span className="flex items-center gap-2">
          Chats
          {connection !== "open" && <span className="text-sm font-normal text-neutral-400">connecting…</span>}
        </span>
      }
      actions={
        <>
          {/* The parents' area: parents only. Teens and kids never see this entry (the server refuses them too). */}
          {role === "parent" && (
            <Link to="/parents" aria-label="Parents' area" className={buttonVariants({ variant: "ghost", size: "icon" })}>
              <ShieldCheck className="size-6" />
            </Link>
          )}
          <Link to="/new" aria-label="New group" className={buttonVariants({ variant: "ghost", size: "icon" })}>
            <Plus className="size-6" />
          </Link>
          <Link to="/me" aria-label="Settings" className={buttonVariants({ variant: "ghost", size: "icon" })}>
            <Settings className="size-6" />
          </Link>
        </>
      }
    >
      <SetupBanner />
      {!loaded && <p className="p-6 text-center text-neutral-500">Loading…</p>}
      <ul className="divide-y divide-neutral-100">
        {sorted.map((conversation) => (
          <li key={conversation.id}>
            <ConversationRow
              conversation={conversation}
              title={conversationTitle(conversation, agent)}
              avatarEntry={conversation.kind === "agent_dm" ? agent : undefined}
              directory={directory}
              directoryIndex={directoryIndex}
              meId={meId}
            />
          </li>
        ))}
      </ul>
      {loaded && sorted.length === 1 && (
        <p className="p-6 text-center text-sm text-neutral-500">Tap + to start a group chat with your family.</p>
      )}
    </Screen>
  );
}

/** One row: avatar, title, preview, time and unread badge. */
function ConversationRow(props: {
  conversation: ConversationSummary;
  title: string;
  avatarEntry: DirectoryEntry | undefined;
  directory: readonly DirectoryEntry[];
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  meId: string;
}) {
  const { conversation } = props;
  const unread = conversation.unreadCount > 0;
  // Highlight the open conversation (also while in its info page or one of its threads).
  const selected = useMatch("/c/:id/*")?.params.id === conversation.id;
  return (
    <Link
      to={`/c/${conversation.id}`}
      aria-current={selected ? "page" : undefined}
      className={cn("flex min-h-18 items-center gap-3 px-4 py-3 active:bg-neutral-50", selected && "lg:bg-indigo-50")}
    >
      {conversation.kind === "agent_dm" ? (
        <Avatar entry={props.avatarEntry} size="lg" />
      ) : (
        <GroupAvatar memberIds={conversation.memberIds} meId={props.meId} directoryIndex={props.directoryIndex} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className={cn("flex-1 truncate text-base", unread ? "font-semibold" : "font-medium")}>{props.title}</span>
          {conversation.muted && <BellOff className="size-4 shrink-0 text-neutral-400" aria-label="Muted" />}
          <span className={cn("shrink-0 text-xs", unread ? "text-indigo-600" : "text-neutral-400")}>
            {formatListTime(conversation.lastMessageAt)}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className={cn("flex-1 truncate text-sm", unread ? "text-neutral-800" : "text-neutral-500")}>
            {preview(conversation, props.directory, props.directoryIndex, props.meId)}
          </span>
          {unread && (
            <span className="min-w-6 shrink-0 rounded-full bg-indigo-600 px-2 py-0.5 text-center text-xs font-semibold text-white">
              {conversation.unreadCount > 99 ? "99+" : conversation.unreadCount}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}

/** Stacked initials of up to two other members. */
function GroupAvatar(props: { memberIds: string[]; meId: string; directoryIndex: ReadonlyMap<string, DirectoryEntry> }) {
  const others = props.memberIds.filter((id) => id !== props.meId).slice(0, 2);
  if (others.length === 0) return <Avatar entry={props.directoryIndex.get(props.meId)} size="lg" />;
  return (
    <div className="relative size-14 shrink-0">
      {others.map((id, i) => (
        <Avatar
          key={id}
          entry={props.directoryIndex.get(id)}
          size="md"
          className={cn("absolute ring-2 ring-white", i === 0 ? "top-0 left-0" : "right-0 bottom-0")}
        />
      ))}
    </div>
  );
}

/** One-line preview of the newest message. */
function preview(
  conversation: ConversationSummary,
  directory: readonly DirectoryEntry[],
  directoryIndex: ReadonlyMap<string, DirectoryEntry>,
  meId: string,
): string {
  const message: ChatMessage | null = conversation.lastMessage;
  if (!message) return conversation.kind === "agent_dm" ? "Ask me anything" : "No messages yet";
  const text =
    message.body !== null
      ? renderMentions(message.body, directory)
      : message.status === "pending"
        ? "Writing…"
        : message.status === "deleted"
          ? "Message removed"
          : "Message withheld";
  if (conversation.kind !== "group" || message.senderKind === "system") return text;
  const who =
    message.senderUserId === meId
      ? "You"
      : message.senderKind === "agent"
        ? directory.find((e) => e.kind === "agent")?.displayName
        : directoryIndex.get(message.senderUserId ?? "")?.displayName;
  return `${who ?? "Someone"}: ${text}`;
}
