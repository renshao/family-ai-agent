/**
 * The message action sheet, opened by long-pressing a message on a touch
 * screen (as in Slack on iPhone): one-tap quick
 * reactions, the full curated emoji picker, and the actions that apply to
 * this message (reply in a thread, remove my own message).
 *
 * Emoji come only from the shared allowlist (`REACTION_EMOJI`), never from
 * the keyboard: the server accepts nothing else, because every emoji there
 * was chosen to be fine for a 10-year-old (PLAN.md §11).
 */
import {
  QUICK_REACTION_EMOJI,
  REACTION_EMOJI,
  type ChatMessage,
  type ReactionEmoji,
  type ReactionKey,
} from "@family-ai/shared";
import { MessageSquareReply, SmilePlus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { hasReacted } from "../lib/reactions.ts";
import { cn, formatTime } from "../lib/utils.ts";

/** Asks the member to confirm removing their message. Shared by the sheet and the desktop button. */
export function confirmRemoval(): boolean {
  return window.confirm("Remove this message for everyone?");
}

/** Props for {@link MessageActions}. */
export type MessageActionsProps = {
  /** The (visible) message the sheet is for. */
  message: ChatMessage;
  /** The signed-in member's id, to show which reactions are theirs. */
  meId: string;
  /** Adds (`add = true`) or removes the member's reaction. The sheet closes afterwards. */
  onReact: (key: ReactionKey, add: boolean) => void;
  /** Opens the message's reply thread; omitted where the message can't start one (e.g. it is a reply). */
  onReply?: (() => void) | undefined;
  /** Removes the message; only given for the member's own messages. */
  onRemove?: (() => void) | undefined;
  /** Closes the sheet. */
  onClose: () => void;
};

/** A bottom sheet with reactions and message actions. */
export function MessageActions(props: MessageActionsProps) {
  const [showAll, setShowAll] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const { onClose } = props;

  // Focus the sheet for screen readers and keyboards; Escape closes it.
  useEffect(() => {
    panel.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  /** Toggles one emoji: adds it, or removes it if it's already mine. */
  function pick(emoji: ReactionEmoji) {
    const key: ReactionKey = { kind: "unicode", emoji };
    props.onReact(key, !hasReacted(props.message.reactions, key, props.meId));
    props.onClose();
  }

  const emojiButton = (emoji: ReactionEmoji, big: boolean) => {
    const mine = hasReacted(props.message.reactions, { kind: "unicode", emoji }, props.meId);
    return (
      <button
        key={emoji}
        type="button"
        onClick={() => pick(emoji)}
        aria-label={mine ? `Remove ${emoji}` : `React with ${emoji}`}
        aria-pressed={mine}
        className={cn(
          "flex items-center justify-center rounded-full transition-colors active:bg-neutral-200",
          big ? "size-12 text-2xl" : "size-11 text-xl",
          mine && "bg-indigo-100 ring-1 ring-indigo-300",
        )}
      >
        {emoji}
      </button>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <button type="button" aria-label="Close" className="absolute inset-0 bg-black/30" onClick={props.onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
        tabIndex={-1}
        className="relative max-h-[80dvh] overflow-y-auto rounded-t-3xl bg-white pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl outline-none"
      >
        <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-neutral-300" aria-hidden />
        <p className="px-5 pt-2 text-center text-xs text-neutral-400">Sent {formatTime(props.message.createdAt)}</p>

        <div className="flex items-center justify-between gap-1 px-4 py-3">
          {QUICK_REACTION_EMOJI.map((emoji) => emojiButton(emoji, true))}
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            aria-label="More emoji"
            aria-expanded={showAll}
            className={cn(
              "flex size-12 items-center justify-center rounded-full text-neutral-600 active:bg-neutral-200",
              showAll && "bg-neutral-100",
            )}
          >
            <SmilePlus className="size-6" />
          </button>
        </div>

        {showAll && (
          <div className="grid grid-cols-7 justify-items-center gap-1 border-t border-neutral-100 px-3 py-3">
            {REACTION_EMOJI.map((emoji) => emojiButton(emoji, false))}
          </div>
        )}

        {(props.onReply || props.onRemove) && (
          <div className="border-t border-neutral-100 px-2 pt-2">
            {props.onReply && (
              <SheetButton
                onClick={() => {
                  props.onClose();
                  props.onReply?.();
                }}
              >
                <MessageSquareReply className="size-5" /> Reply in thread
              </SheetButton>
            )}
            {props.onRemove && (
              <SheetButton
                className="text-red-600"
                onClick={() => {
                  if (!confirmRemoval()) return;
                  props.onClose();
                  props.onRemove?.();
                }}
              >
                <Trash2 className="size-5" /> Remove
              </SheetButton>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** A full-width row button in the sheet. */
function SheetButton(props: { onClick: () => void; className?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={cn("flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-base active:bg-neutral-100", props.className)}
    >
      {props.children}
    </button>
  );
}
