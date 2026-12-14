/**
 * Makes a one-time device link and shows it as a QR code plus a link to copy
 * or share, so another device can sign in and save its own passkey. Used on
 * the Me screen (for yourself) and on a child's page (an admin's recovery link).
 *
 * The link is a sign-in credential for the whole account, so the UI says so,
 * shows when it stops working, and drops it from the screen once expired.
 */
import { DEVICE_LINK_TTL_MINUTES, type DeviceLinkResponse } from "@family-ai/shared";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** How often the "works until" state is re-checked, in milliseconds. */
const EXPIRY_CHECK_MS = 15_000;

/**
 * @param props.endpoint `POST` route that makes the link (`/api/device-links`, or
 *   `/api/device-links/members/:id` for an admin's recovery link).
 * @param props.buttonLabel Label of the button that makes the link.
 * @param props.forWhom Who the link signs in as, in words ("you", or the child's name).
 * @param props.onMade Called after a link is made (e.g. to refresh a history list).
 */
export function DeviceLinkMaker(props: { endpoint: string; buttonLabel: string; forWhom: string; onMade?: () => void }) {
  const [link, setLink] = useState<DeviceLinkResponse | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // Re-check expiry while a link is shown, and drop it once it no longer works.
  useEffect(() => {
    if (!link) return;
    const timer = setInterval(() => setNow(Date.now()), EXPIRY_CHECK_MS);
    return () => clearInterval(timer);
  }, [link]);
  const expired = link !== null && new Date(link.expiresAt).getTime() <= now;

  async function make() {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const made = await api<DeviceLinkResponse>(props.endpoint, { json: {} });
      setLink(made);
      setNow(Date.now());
      setQrCode(await QRCode.toDataURL(made.url, { margin: 1, width: 240 }));
      props.onMade?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't make a link. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!link) return;
    await navigator.clipboard.writeText(link.url);
    setCopied(true);
  }

  async function share() {
    if (!link) return;
    // The system share sheet (e.g. AirDrop or Messages to your own phone).
    await navigator.share({ title: "Sign-in link", url: link.url }).catch(() => {});
  }

  if (!link || expired) {
    return (
      <div className="flex flex-col gap-2">
        {expired && <p className="text-sm text-neutral-600">That link has expired.</p>}
        <Button variant="outline" onClick={make} disabled={busy}>
          {busy ? "Making a link…" : props.buttonLabel}
        </Button>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
      </div>
    );
  }

  const until = new Date(link.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        Scan this with the other device's camera, or send it the link. It signs in as <strong>{props.forWhom}</strong>,
        works once, and stops working at {until} ({DEVICE_LINK_TTL_MINUTES} minutes).
      </p>
      {qrCode && (
        <img src={qrCode} alt="QR code of the sign-in link" className="size-60 self-center rounded-lg border border-neutral-200" />
      )}
      <Input readOnly className="font-mono text-xs" value={link.url} onFocus={(e) => e.currentTarget.select()} />
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={copy}>
          {copied ? "Copied" : "Copy link"}
        </Button>
        {"share" in navigator && (
          <Button variant="secondary" className="flex-1" onClick={share}>
            Share…
          </Button>
        )}
      </div>
      <p className="text-neutral-600">
        Only send it to a device you trust: whoever opens it can use this account. Making a new link cancels this one.
      </p>
    </div>
  );
}
