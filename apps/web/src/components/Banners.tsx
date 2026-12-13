/**
 * Prompts shown above the conversation list:
 * - On iPhone Safari (not installed): how to add the app to the home screen,
 *   which iOS requires before it allows notifications.
 * - When notifications are possible but not on yet: a button to turn them
 *   on (iOS only asks for permission in response to a tap).
 * Both can be dismissed; the choice is remembered on this device.
 */
import { Bell, Share, X } from "lucide-react";
import { useEffect, useState } from "react";
import { enablePush, getPushState, type PushState } from "../lib/push.ts";
import { Button } from "./ui/button.tsx";

/** localStorage key remembering a dismissed banner. */
const DISMISSED_KEY = "family-ai:dismissed-banner";

/** The push/install banner, or nothing. */
export function SetupBanner() {
  const [state, setState] = useState<PushState | null>(null);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getPushState()
      .then(setState)
      .catch(() => setState("unsupported"));
  }, []);

  if (state === null || dismissed === state) return null;

  function dismiss() {
    if (!state) return;
    localStorage.setItem(DISMISSED_KEY, state);
    setDismissed(state);
  }

  if (state === "needs-install") {
    return (
      <Banner onDismiss={dismiss} icon={<Share className="size-5" />}>
        <p className="font-medium">Install the app for notifications</p>
        <p className="text-sm text-neutral-600">
          In Safari, tap <Share className="inline size-4 align-text-bottom" aria-label="Share" /> Share, then{" "}
          <strong>Add to Home Screen</strong>. Open the app from your home screen to turn on notifications.
        </p>
      </Banner>
    );
  }

  if (state === "default") {
    return (
      <Banner onDismiss={dismiss} icon={<Bell className="size-5" />}>
        <p className="font-medium">Get notified about new messages</p>
        <Button
          size="sm"
          className="mt-2 self-start"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setState(await enablePush().catch((): PushState => "default"));
            setBusy(false);
          }}
        >
          Turn on notifications
        </Button>
      </Banner>
    );
  }

  return null;
}

/** A dismissible info card. */
function Banner(props: { icon: React.ReactNode; onDismiss: () => void; children: React.ReactNode }) {
  return (
    <div className="mx-3 mt-3 flex gap-3 rounded-2xl border border-indigo-100 bg-indigo-50 p-3">
      <div className="mt-0.5 text-indigo-600">{props.icon}</div>
      <div className="flex min-w-0 flex-1 flex-col">{props.children}</div>
      <Button variant="ghost" size="icon" className="-m-2 size-10 shrink-0" aria-label="Dismiss" onClick={props.onDismiss}>
        <X className="size-5" />
      </Button>
    </div>
  );
}
