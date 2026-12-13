/**
 * Simple building blocks for the signed-out screens (sign-in, invite). The
 * chat screens use the shadcn/ui-style components in `src/components/ui/`.
 */
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";

/** Centered, phone-width page with a title. */
export function Page(props: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-6 p-6">
      <h1 className="text-2xl font-semibold">{props.title}</h1>
      {props.children}
    </main>
  );
}

/** Primary (filled) or secondary (outlined) button. */
export function Button({
  variant = "primary",
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" }) {
  const look =
    variant === "primary"
      ? "bg-neutral-900 text-white hover:bg-neutral-700"
      : "border border-neutral-300 hover:bg-neutral-100";
  return (
    <button
      className={`rounded-lg px-4 py-3 font-medium disabled:opacity-50 ${look} ${className}`}
      {...rest}
    />
  );
}

/** Labelled text input. */
export function Field({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium">
      {label}
      <input className="rounded-lg border border-neutral-300 px-3 py-2 text-base font-normal" {...rest} />
    </label>
  );
}

/** Error text, or nothing when there is no error. */
export function ErrorText(props: { error: string | null }) {
  if (!props.error) return null;
  return (
    <p role="alert" className="text-sm text-red-700">
      {props.error}
    </p>
  );
}
