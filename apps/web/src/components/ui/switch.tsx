/** An on/off switch (a checkbox styled as an iOS toggle), with a label. */
import { cn } from "../../lib/utils.ts";

/** Labelled switch. The whole row is the tap target. */
export function Switch(props: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4 py-2">
      <span className="flex flex-col">
        <span className="text-base">{props.label}</span>
        {props.description && <span className="text-sm text-neutral-500">{props.description}</span>}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="peer sr-only"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span
        aria-hidden
        className={cn(
          "relative h-7 w-12 shrink-0 rounded-full transition-colors peer-disabled:opacity-50 peer-focus-visible:outline-2 peer-focus-visible:outline-indigo-500",
          props.checked ? "bg-indigo-600" : "bg-neutral-300",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 size-6 rounded-full bg-white shadow transition-transform",
            props.checked ? "translate-x-5.5" : "translate-x-0.5",
          )}
        />
      </span>
    </label>
  );
}
