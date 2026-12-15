/**
 * The desktop emoji picker: a small popover anchored to a message's
 * "add reaction" button, as in Slack. Touch screens use the long-press
 * action sheet instead (`MessageActions`).
 *
 * Emoji come only from the shared allowlist (`REACTION_EMOJI`): the server
 * accepts nothing else, because every emoji there was chosen to be fine for a
 * 10-year-old (PLAN.md §11).
 */
import { REACTION_EMOJI, type MessageReaction, type ReactionEmoji, type ReactionKey } from "@family-ai/shared";
import { useEffect } from "react";
import { hasReacted } from "../lib/reactions.ts";
import { cn } from "../lib/utils.ts";

/** Popover width in px; the left edge is clamped so it never leaves the window. */
const POPOVER_WIDTH_PX = 304;

/** Popover height cap in px (matches `max-h-64`), used to decide whether it fits below the button. */
const POPOVER_MAX_HEIGHT_PX = 256;

/** Gap in px between the button and the popover, and between the popover and the window edge. */
const GAP_PX = 6;

/** Props for {@link ReactionPopover}. */
export type ReactionPopoverProps = {
  /** Where the "add reaction" button is on screen; the popover opens next to it. */
  anchor: DOMRect;
  /** The message's current reactions, to mark which emoji are already mine. */
  reactions: readonly MessageReaction[];
  /** The signed-in member's id. */
  meId: string;
  /** Adds (`add = true`) or removes the member's reaction. The popover closes afterwards. */
  onReact: (key: ReactionKey, add: boolean) => void;
  /** Closes the popover. */
  onClose: () => void;
};

/** A floating grid of every allowed emoji. */
export function ReactionPopover(props: ReactionPopoverProps) {
  const { onClose } = props;

  // Escape closes it, like the sheet.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Open below the button if it fits, otherwise above; keep inside the window horizontally.
  const roomBelow = window.innerHeight - props.anchor.bottom;
  const opensBelow = roomBelow >= POPOVER_MAX_HEIGHT_PX + 2 * GAP_PX || roomBelow >= props.anchor.top;
  const left = Math.max(GAP_PX, Math.min(props.anchor.left, window.innerWidth - POPOVER_WIDTH_PX - GAP_PX));
  const vertical = opensBelow
    ? { top: props.anchor.bottom + GAP_PX }
    : { bottom: window.innerHeight - props.anchor.top + GAP_PX };

  function pick(emoji: ReactionEmoji) {
    const key: ReactionKey = { kind: "unicode", emoji };
    props.onReact(key, !hasReacted(props.reactions, key, props.meId));
    props.onClose();
  }

  return (
    <div className="fixed inset-0 z-50">
      {/* Click anywhere outside to dismiss. */}
      <button type="button" aria-label="Close" tabIndex={-1} className="absolute inset-0 cursor-default" onClick={props.onClose} />
      <div
        role="dialog"
        aria-label="Add reaction"
        style={{ left, width: POPOVER_WIDTH_PX, ...vertical }}
        className="absolute max-h-64 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-2 shadow-xl"
      >
        <div className="grid grid-cols-7 gap-1">
          {REACTION_EMOJI.map((emoji) => {
            const mine = hasReacted(props.reactions, { kind: "unicode", emoji }, props.meId);
            return (
              <button
                key={emoji}
                type="button"
                autoFocus={emoji === REACTION_EMOJI[0]}
                onClick={() => pick(emoji)}
                aria-label={mine ? `Remove ${emoji}` : `React with ${emoji}`}
                aria-pressed={mine}
                className={cn(
                  "flex size-9 items-center justify-center rounded-lg text-xl hover:bg-neutral-100",
                  mine && "bg-indigo-100 ring-1 ring-indigo-300 hover:bg-indigo-100",
                )}
              >
                {emoji}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
