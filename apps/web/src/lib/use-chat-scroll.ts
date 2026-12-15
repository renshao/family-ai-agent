/**
 * Scroll behaviour shared by the chat screens (a conversation's main
 * timeline and a reply thread): stay pinned to the bottom while new messages
 * arrive, keep the view still when an older page is prepended, and load
 * older messages when the member scrolls near the top.
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** Within this many px of the bottom counts as "at the bottom" (new messages keep it scrolled down). */
const STICK_TO_BOTTOM_PX = 120;

/** Within this many px of the top, older history is loaded. */
const LOAD_OLDER_PX = 200;

/** Inputs for {@link useChatScroll}. */
export type ChatScrollOptions = {
  /** Identifies what is on screen (e.g. the conversation or thread id); a change starts again at the bottom. */
  screenKey: string;
  /** Changes whenever the content grows (message count, streamed text length, typing), to re-pin to the bottom. */
  contentKey: string;
  /** Whether older messages exist and aren't already being fetched. */
  canLoadOlder: boolean;
  /** Fetches the next older page. */
  loadOlder: () => void;
};

/**
 * Manages a chat screen's scroll position.
 *
 * @returns `bodyRef` and `onScroll` for the scrolling element, and
 *   `stickToBottom()` to call before sending, so the member sees their message.
 */
export function useChatScroll(options: ChatScrollOptions) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  /** Scroll height before an older page was prepended, to keep the view still. */
  const heightBeforeOlder = useRef<number | null>(null);
  const { screenKey, contentKey, canLoadOlder, loadOlder } = options;

  // A different screen starts at the bottom.
  useEffect(() => {
    atBottom.current = true;
  }, [screenKey]);

  // Keep position: stick to the bottom for new content, stay still when older content loads.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (heightBeforeOlder.current !== null) {
      el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
      heightBeforeOlder.current = null;
    } else if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [contentKey]);

  const onScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX;
    if (el.scrollTop < LOAD_OLDER_PX && canLoadOlder) {
      heightBeforeOlder.current = el.scrollHeight;
      loadOlder();
    }
  }, [canLoadOlder, loadOlder]);

  const stickToBottom = useCallback(() => {
    atBottom.current = true;
  }, []);

  return { bodyRef, onScroll, stickToBottom };
}
