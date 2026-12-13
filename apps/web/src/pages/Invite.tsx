/**
 * Invite acceptance: shows who the invite is for, creates the account
 * (signing this device in), then registers a passkey so the member can sign
 * in again later. Teens and kids have no other way to sign in, so the passkey
 * step matters.
 */
import type { InvitePreview } from "@family-ai/shared";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError, api } from "../lib/api.ts";
import { authClient } from "../lib/auth-client.ts";
import { Button, ErrorText, Field, Page } from "../ui.tsx";

/** Where the invitee is in the flow. */
type Stage = "loading" | "invalid" | "ready" | "passkey" | "done";

export function InvitePage(props: { token: string }) {
  const [stage, setStage] = useState<Stage>("loading");
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Load the invite preview once.
  useEffect(() => {
    api<InvitePreview>(`/api/invites/${encodeURIComponent(props.token)}`)
      .then((preview) => {
        setInvite(preview);
        setStage("ready");
      })
      .catch(() => setStage("invalid"));
  }, [props.token]);

  /** Redeems the invite. On success this device is signed in as the new member. */
  async function accept(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/invite/accept", {
        json: { token: props.token, ...(invite?.needsEmail ? { email } : {}) },
      });
      setStage("passkey");
      await createPasskey();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't join. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  /** Saves a passkey on this device (e.g. to iCloud Keychain) for future sign-ins. */
  async function createPasskey() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.passkey.addPasskey();
    setBusy(false);
    if (error) {
      setError(error.message ?? "The passkey wasn't saved.");
      return;
    }
    setStage("done");
    window.location.assign("/");
  }

  if (stage === "loading") return <Page title="Loading…">{null}</Page>;
  if (stage === "invalid" || !invite) {
    return (
      <Page title="Invite not valid">
        <p>This invite link is invalid, already used, or expired. Ask a parent for a new one.</p>
      </Page>
    );
  }

  if (stage === "passkey" || stage === "done") {
    return (
      <Page title="Save your passkey">
        <p>Your passkey lets you sign in on this device with Face ID or Touch ID.</p>
        <Button onClick={createPasskey} disabled={busy}>
          {busy ? "Waiting for your device…" : "Create passkey"}
        </Button>
        <ErrorText error={error} />
      </Page>
    );
  }

  return (
    <Page title={`Join ${invite.familyName}`}>
      <p>
        You're joining as <strong>{invite.displayName}</strong> (@{invite.handle}).
      </p>
      <form onSubmit={accept} className="flex flex-col gap-4">
        {invite.needsEmail && (
          <Field
            label="Your email (for sign-in links)"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        )}
        <Button type="submit" disabled={busy}>
          Join and create passkey
        </Button>
      </form>
      <ErrorText error={error} />
    </Page>
  );
}
