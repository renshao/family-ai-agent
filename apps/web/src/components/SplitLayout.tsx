/**
 * App shell for all signed-in screens. On wide windows (`lg`, 1024px and up)
 * it is a Slack-style split view: the conversation list is a permanent
 * sidebar on the left and the selected screen fills the right-hand pane. On
 * narrow windows (phones) it shows one pane at a time: the list at `/`, and
 * the selected screen everywhere else, exactly as before.
 */
import { MessagesSquare } from "lucide-react";
import { Outlet, useLocation } from "react-router";
import { ConversationListPage } from "../pages/ConversationList.tsx";
import { cn } from "../lib/utils.ts";

/** Layout route element: conversation list on the left, `<Outlet />` on the right. */
export function SplitLayout() {
  // `/` is the home route: on a phone it *is* the conversation list.
  const isHome = useLocation().pathname === "/";
  return (
    <div className="flex h-dvh bg-white">
      {/* Sidebar: always visible when wide; on narrow screens only at `/`. */}
      <aside
        className={cn(
          "h-full min-w-0 flex-1 lg:flex-none lg:w-80 xl:w-96 lg:shrink-0 lg:border-r lg:border-neutral-200",
          isHome ? "block" : "hidden lg:block",
        )}
      >
        <ConversationListPage />
      </aside>
      {/* Detail pane: always visible except on a narrow `/`, where the list takes the whole screen. */}
      <div className={cn("h-full min-w-0 flex-1", isHome ? "hidden lg:block" : "block")}>
        <Outlet />
      </div>
    </div>
  );
}

/** Detail pane at `/` on wide windows, when no conversation is selected. (Never visible on phones.) */
export function NoSelection() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-neutral-400">
      <MessagesSquare className="size-12" />
      <p className="text-sm">Pick a chat to start talking.</p>
    </div>
  );
}
