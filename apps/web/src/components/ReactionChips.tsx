/**
 * The row under a message: reaction chips (each emoji with its count,
 * highlighted when the member added it; tapping one toggles the member's own
 * reaction) followed by an "add reaction" button, as in Slack.
 *
 * - Touch screens: the row appears once there is a reaction, and its add
 *   button opens the action sheet. The first reaction comes from a long press.
 * - Desktop (fine pointer): the row is always there, with the add button
 *   (opens the emoji popover) and the reply / remove actions, because a
 *   mouse click on the bubble no longer opens the sheet.
 *
 * Reaction kinds this client doesn't know are skipped (PLAN.md §11).
 */
import { MessageSquareReply, SmilePlus, Trash2 } from "lucide-react";
import type { DirectoryEntry, MessageReaction, ReactionKey } from "@family-ai/shared";
import { renderableReactions } from "../lib/reactions.ts";
import { cn } from "../lib/utils.ts";

/** Props for {@link ReactionChips}. */
export type ReactionChipsProps = {
  /** The message's reactions, in the server's order. */
  reactions: readonly MessageReaction[];
  /** The signed-in member's id. */
  meId: string;
  /** Directory by id, for the names in each chip's label. */
  directoryIndex: ReadonlyMap<string, DirectoryEntry>;
  /** Right-align the chips (under the member's own messages). */
  alignEnd: boolean;
  /** Adds (`add = true`) or removes the member's reaction. */
  onToggle: (key: ReactionKey, add: boolean) => void;
  /** The "add reaction" button was pressed; receives the button so a popover can anchor to it. */
  onAdd: (button: HTMLElement) => void;
  /** Opens the message's reply thread; omitted where the message can't start one. */
  onReply?: (() => void) | undefined;
  /** Removes the message; only given for the member's own messages. */
  onRemove?: (() => void) | undefined;
};

/** The chips and action buttons under one message. */
export function ReactionChips(props: ReactionChipsProps) {
  const reactions = renderableReactions(props.reactions);
  // With no reactions the row is for desktops only; touch screens hide it entirely.
  return (
    <div
      className={cn(
        "mt-1 flex-wrap items-center gap-1",
        reactions.length === 0 ? "hidden pointer-fine:flex" : "flex",
        props.alignEnd && "justify-end",
      )}
    >
      {reactions.map((reaction) => {
        const mine = reaction.userIds.includes(props.meId);
        const names = reaction.userIds.map((id) =>
          id === props.meId ? "you" : (props.directoryIndex.get(id)?.displayName ?? "someone"),
        );
        return (
          <button
            key={`${reaction.key.kind}:${reaction.key.emoji}`}
            type="button"
            onClick={() => props.onToggle(reaction.key, !mine)}
            aria-pressed={mine}
            aria-label={`${reaction.key.emoji} from ${names.join(", ")}. ${mine ? "Tap to remove yours." : "Tap to add yours."}`}
            title={names.join(", ")}
            className={cn(
              "flex min-h-8 items-center gap-1 rounded-full border px-2 text-sm",
              mine ? "border-indigo-300 bg-indigo-50 text-indigo-700" : "border-neutral-200 bg-white text-neutral-700",
            )}
          >
            <span className="text-base leading-none">{reaction.key.emoji}</span>
            <span className="tabular-nums">{reaction.userIds.length}</span>
          </button>
        );
      })}
      <RowButton label="Add reaction" onClick={(event) => props.onAdd(event.currentTarget)} bordered={reactions.length > 0}>
        <SmilePlus className="size-4" />
      </RowButton>
      {props.onReply && (
        <RowButton label="Reply in thread" onClick={props.onReply} desktopOnly>
          <MessageSquareReply className="size-4" />
        </RowButton>
      )}
      {props.onRemove && (
        <RowButton label="Remove message" onClick={props.onRemove} desktopOnly danger>
          <Trash2 className="size-4" />
        </RowButton>
      )}
    </div>
  );
}

/** A small icon button at the end of the row. */
function RowButton(props: {
  label: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
  /** Outline it like a chip (used for the add button next to existing chips). */
  bordered?: boolean;
  /** Hidden on touch screens, where the action sheet offers the same action. */
  desktopOnly?: boolean;
  /** Red on hover, for destructive actions. */
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-label={props.label}
      title={props.label}
      className={cn(
        "items-center justify-center rounded-full text-neutral-400",
        props.desktopOnly ? "hidden pointer-fine:flex" : "flex",
        props.bordered ? "min-h-8 border border-neutral-200 bg-white px-2" : "size-7",
        props.danger ? "hover:bg-red-50 hover:text-red-600" : "hover:bg-neutral-100 hover:text-neutral-700",
      )}
    >
      {props.children}
    </button>
  );
}
