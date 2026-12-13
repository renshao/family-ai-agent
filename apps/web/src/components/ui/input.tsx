/** Text input in the shadcn/ui style. 16px text so iOS Safari doesn't zoom on focus. */
import type { InputHTMLAttributes } from "react";
import { cn } from "../../lib/utils.ts";

/** A styled `<input>`. */
export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "min-h-11 w-full rounded-xl border border-neutral-300 bg-white px-3 text-base outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20",
        className,
      )}
      {...props}
    />
  );
}

/** A label stacked above its control. */
export function Label(props: { text: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={cn("flex flex-col gap-1.5 text-sm font-medium text-neutral-700", props.className)}>
      {props.text}
      {props.children}
    </label>
  );
}
