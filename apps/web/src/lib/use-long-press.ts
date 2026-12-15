/**
 * Long-press detection for touch screens: the gesture that opens a message's
 * action sheet, as in Slack on iPhone. Mouse clicks never count; on a
 * desktop the always-visible buttons under each message are used instead.
 */
import { useCallback, useRef, type PointerEvent } from "react";

/** How long a finger must stay down before it counts as a long press (ms). Matches the usual iOS/Android feel. */
export const LONG_PRESS_MS = 450;

/** How far (px) the finger may drift before the press is treated as a scroll or swipe and cancelled. */
const MOVE_TOLERANCE_PX = 10;

/** Event handlers to spread onto the element that should respond to a long press. */
export type LongPressHandlers = {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  /** Suppresses the browser's own long-press menu (Android) after a touch press. */
  onContextMenu: (event: React.MouseEvent<HTMLElement>) => void;
};

/**
 * Returns pointer handlers that call `onLongPress` after a touch or pen press
 * is held still for {@link LONG_PRESS_MS}. Scrolling cancels the press (the
 * browser sends `pointercancel` once it takes over the touch).
 *
 * @param onLongPress Called once per completed long press.
 */
export function useLongPress(onLongPress: () => void): LongPressHandlers {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  /** Whether the latest pointer was a finger/pen, so right-click on a desktop keeps its normal menu. */
  const lastWasTouch = useRef(false);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  }, []);

  return {
    onPointerDown: (event) => {
      lastWasTouch.current = event.pointerType !== "mouse";
      if (!lastWasTouch.current) return;
      cancel();
      start.current = { x: event.clientX, y: event.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        onLongPress();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (event) => {
      if (!start.current) return;
      if (Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > MOVE_TOLERANCE_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: (event) => {
      if (lastWasTouch.current) event.preventDefault();
    },
  };
}
