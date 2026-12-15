/**
 * Reaction chips under a message: each emoji with its count, highlighted
 * when the member added it. Tapping a chip adds or removes the member's own
 * reaction; the chip's label says who reacted. Reaction kinds this client
 * doesn't know are skipped (PLAN.md §11).
 */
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
};

/** A row of reaction chips; renders nothing when there are none. */
export function ReactionChips(props: ReactionChipsProps) {
  const reactions = renderableReactions(props.reactions);
  if (reactions.length === 0) return null;
  return (
    <div className={cn("mt-1 flex flex-wrap gap-1", props.alignEnd && "justify-end")}>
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
    </div>
  );
}
