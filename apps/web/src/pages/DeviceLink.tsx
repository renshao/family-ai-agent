/**
 * The page a device link opens (`/device/:token`) on the new device: says
 * whose account it signs in to, signs this device in, then saves a passkey
 * here so the member can sign in on it later without a link.
 */
import type { DeviceLinkPreview } from "@family-ai/shared";
import { useEffect, useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { authClient } from "../lib/auth-client.ts";
import { Button, ErrorText, Page } from "../ui.tsx";

/** Where the member is in the flow. */
type Stage = "loading" | "invalid" | "ready" | "passkey";

export function DeviceLinkPage(props: { token: string }) {
  const [stage, setStage] = useState<Stage>("loading");
  const [preview, setPreview] = useState<DeviceLinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Load the preview once. Any failure means the link doesn't work.
  useEffect(() => {
    api<DeviceLinkPreview>(`/api/device-links/${encodeURIComponent(props.token)}`)
      .then((loaded) => {
        setPreview(loaded);
        setStage("ready");
      })
      .catch(() => setStage("invalid"));
  }, [props.token]);

  /** Uses the link: this device is now signed in as the member. */
  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/device-link/redeem", { json: { token: props.token } });
      setStage("passkey");
      await savePasskey();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't sign in. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  /** Saves a passkey on this device (e.g. to iCloud Keychain) for future sign-ins. */
  async function savePasskey() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.passkey.addPasskey();
    setBusy(false);
    if (error) {
      setError(error.message ?? "The passkey wasn't saved.");
      return;
    }
    window.location.assign("/");
  }

  if (stage === "loading") return <Page title="Loading…">{null}</Page>;
  if (stage === "invalid" || !preview) {
    return (
      <Page title="Link not valid">
        <p>This sign-in link has expired, was already used, or was replaced by a newer one.</p>
        <p>Make a new one on a device where you're already signed in (Me → Add another device).</p>
      </Page>
    );
  }

  if (stage === "passkey") {
    return (
      <Page title="Save a passkey">
        <p>You're signed in. Save a passkey so this device can sign in with Face ID or Touch ID next time.</p>
        <Button onClick={savePasskey} disabled={busy}>
          {busy ? "Waiting for your device…" : "Save passkey"}
        </Button>
        <ErrorText error={error} />
      </Page>
    );
  }

  const until = new Date(preview.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <Page title="Add this device">
      <p>
        This signs this device in as <strong>{preview.displayName}</strong> (@{preview.handle}) in{" "}
        {preview.familyName}
        {preview.madeBy ? `, using a link ${preview.madeBy} made` : ""}. The link works until {until}.
      </p>
      {preview.role !== "parent" && <p>Your parents will be told that a new device was added.</p>}
      <p className="text-sm text-neutral-600">If you didn't ask for this link, close this page.</p>
      <Button onClick={signIn} disabled={busy}>
        {busy ? "Signing in…" : "Sign in and save a passkey"}
      </Button>
      <ErrorText error={error} />
    </Page>
  );
}
