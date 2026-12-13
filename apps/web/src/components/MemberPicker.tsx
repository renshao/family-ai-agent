/** A checklist of family members, used when creating a group or adding people to one. */
import type { DirectoryEntry } from "@family-ai/shared";
import { Check } from "lucide-react";
import { cn } from "../lib/utils.ts";
import { Avatar } from "./ui/avatar.tsx";

/** Tap-to-select list of people. */
export function MemberPicker(props: {
  /** People who can be picked. */
  people: readonly DirectoryEntry[];
  /** Currently selected ids. */
  selected: ReadonlySet<string>;
  /** Toggles one person. */
  onToggle: (id: string) => void;
}) {
  if (props.people.length === 0) {
    return <p className="py-3 text-sm text-neutral-500">Everyone in the family is already here.</p>;
  }
  return (
    <ul className="divide-y divide-neutral-100">
      {props.people.map((person) => {
        const on = props.selected.has(person.id);
        return (
          <li key={person.id}>
            <button
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => props.onToggle(person.id)}
              className="flex min-h-14 w-full items-center gap-3 py-2 text-left"
            >
              <Avatar entry={person} />
              <span className="flex-1">
                <span className="block font-medium">{person.displayName}</span>
                <span className="block text-sm text-neutral-500">@{person.handle}</span>
              </span>
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border-2",
                  on ? "border-indigo-600 bg-indigo-600 text-white" : "border-neutral-300",
                )}
              >
                {on && <Check className="size-4" />}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
