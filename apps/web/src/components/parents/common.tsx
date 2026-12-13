/**
 * Small building blocks shared by the parents' area screens: cards, loading
 * and error states, a confirmation-free inline status line, and a link row.
 */
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "../../lib/utils.ts";

/** A bordered section with an optional heading and action on the right. */
export function Card(props: { title?: ReactNode; action?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={cn("flex flex-col gap-3 rounded-2xl border border-neutral-200 p-4", props.className)}>
      {(props.title || props.action) && (
        <div className="flex items-center justify-between gap-2">
          {props.title && <h2 className="font-semibold">{props.title}</h2>}
          {props.action}
        </div>
      )}
      {props.children}
    </section>
  );
}

/** "Loading…", an error with a retry, or nothing. */
export function LoadState(props: { loading: boolean; error: string | null; onRetry?: () => void }) {
  if (props.error) {
    return (
      <p role="alert" className="text-sm text-red-700">
        {props.error}{" "}
        {props.onRetry && (
          <button type="button" className="underline" onClick={props.onRetry}>
            Try again
          </button>
        )}
      </p>
    );
  }
  if (props.loading) return <p className="text-sm text-neutral-500">Loading…</p>;
  return null;
}

/** A full-width navigation row: icon, label, optional detail and a chevron. */
export function LinkRow(props: { to: string; icon?: ReactNode; label: string; detail?: ReactNode }) {
  return (
    <Link to={props.to} className="flex min-h-12 items-center gap-3 py-2 active:bg-neutral-50">
      {props.icon && <span className="text-neutral-500">{props.icon}</span>}
      <span className="flex-1 font-medium">{props.label}</span>
      {props.detail && <span className="text-sm text-neutral-500">{props.detail}</span>}
      <ChevronRight className="size-5 text-neutral-400" aria-hidden />
    </Link>
  );
}

/** A small pill label, e.g. "Undelivered" or "Reviewed". */
export function Pill(props: { tone: "red" | "amber" | "neutral" | "green" | "violet"; children: ReactNode }) {
  const tones = {
    red: "bg-red-100 text-red-800",
    amber: "bg-amber-100 text-amber-900",
    neutral: "bg-neutral-100 text-neutral-700",
    green: "bg-emerald-100 text-emerald-800",
    violet: "bg-violet-100 text-violet-800",
  };
  return <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", tones[props.tone])}>{props.children}</span>;
}
