/** Round avatar: the member's picture, or their initial on a colour derived from their id. */
import type { DirectoryEntry } from "@family-ai/shared";
import { Sparkles } from "lucide-react";
import { cn, initial } from "../../lib/utils.ts";

/** Background colours for initials, picked by hashing the id so each person keeps theirs. */
const PALETTE = ["bg-rose-500", "bg-amber-500", "bg-emerald-500", "bg-sky-500", "bg-fuchsia-500", "bg-teal-500"];

/** Picks a stable palette colour for an id. */
function colourFor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return PALETTE[Math.abs(hash) % PALETTE.length]!;
}

/**
 * An avatar for a directory entry (member or agent). The agent always gets
 * the same distinct look so it is never mistaken for a person.
 */
export function Avatar(props: { entry: DirectoryEntry | undefined; size?: "sm" | "md" | "lg"; className?: string }) {
  const size = { sm: "size-7 text-xs", md: "size-10 text-base", lg: "size-14 text-xl" }[props.size ?? "md"];
  const entry = props.entry;
  if (entry?.kind === "agent") {
    return (
      <div className={cn("flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-white", size, props.className)}>
        <Sparkles className="size-1/2" aria-hidden />
      </div>
    );
  }
  if (entry?.avatarUrl) {
    return <img src={entry.avatarUrl} alt="" className={cn("shrink-0 rounded-full object-cover", size, props.className)} />;
  }
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full font-semibold text-white",
        entry ? colourFor(entry.id) : "bg-neutral-400",
        size,
        props.className,
      )}
      aria-hidden
    >
      {initial(entry?.displayName ?? "?")}
    </div>
  );
}
