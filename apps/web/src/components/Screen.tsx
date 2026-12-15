/**
 * Full-height mobile screen: a header that respects the iPhone notch
 * (safe-area insets), a scrolling body, and an optional footer above the
 * home indicator. Fills its parent, which is `SplitLayout`'s `100dvh` container,
 * so the keyboard and Safari's toolbars don't push content off screen.
 */
import { ChevronLeft } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

/** One app screen. */
export function Screen(props: {
  /** Header title (text or a custom element). */
  title: ReactNode;
  /** Path for the back button; omitted on top-level screens. */
  back?: string;
  /** Header buttons on the right. */
  actions?: ReactNode;
  /** Pinned below the scrolling body (e.g. the composer). */
  footer?: ReactNode;
  /** Extra classes for the scrolling body. */
  bodyClassName?: string;
  /** Ref to the scrolling body (for scroll position handling). */
  bodyRef?: React.Ref<HTMLDivElement>;
  /** Scroll handler for the body. */
  onScroll?: React.UIEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  return (
    <div className="flex h-full flex-col bg-white">
      <header className="shrink-0 border-b border-neutral-200 bg-white/95 pt-[env(safe-area-inset-top)] backdrop-blur">
        <div className="flex min-h-14 items-center gap-1 px-2 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]">
          {props.back !== undefined ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Back"
              // Back to home is pointless when the conversation list is a permanent sidebar (`lg`).
              className={cn(props.back === "/" && "lg:hidden")}
              onClick={() => navigate(props.back!)}
            >
              <ChevronLeft className="size-6" />
            </Button>
          ) : (
            <div className="w-2" />
          )}
          <div className="min-w-0 flex-1 truncate text-lg font-semibold">{props.title}</div>
          {props.actions}
        </div>
      </header>
      <main
        ref={props.bodyRef}
        onScroll={props.onScroll}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]",
          !props.footer && "pb-[env(safe-area-inset-bottom)]",
          props.bodyClassName,
        )}
      >
        {props.children}
      </main>
      {props.footer && (
        <footer className="shrink-0 border-t border-neutral-200 bg-white pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
          {props.footer}
        </footer>
      )}
    </div>
  );
}
