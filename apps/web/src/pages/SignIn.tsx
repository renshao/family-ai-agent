/**
 * Sign-in screen: passkey for everyone, plus an emailed magic link for
 * parents (teens and kids have no email on file and use passkeys only).
 */
import { useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client.ts";
import { Button, ErrorText, Field, Page } from "../ui.tsx";

export function SignInPage() {
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [linkSent, setLinkSent] = useState(false);
  const [busy, setBusy] = useState(false);

  /** Asks the device for a passkey; on success the session cookie is set. */
  async function signInWithPasskey() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.signIn.passkey();
    setBusy(false);
    if (error) {
      setError(error.message ?? "Couldn't sign in with a passkey.");
      return;
    }
    window.location.assign("/");
  }

  /** Emails a one-time sign-in link. Unknown addresses fail quietly server-side. */
  async function sendMagicLink(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await authClient.signIn.magicLink({ email, callbackURL: "/" });
    setBusy(false);
    if (error) {
      setError(error.message ?? "Couldn't send the link.");
      return;
    }
    setLinkSent(true);
  }

  return (
    <Page title="Sign in">
      <Button onClick={signInWithPasskey} disabled={busy}>
        Sign in with passkey
      </Button>

      <form onSubmit={sendMagicLink} className="flex flex-col gap-3 border-t border-neutral-200 pt-6">
        <p className="text-sm text-neutral-600">Parents can also get a sign-in link by email.</p>
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Button type="submit" variant="secondary" disabled={busy || linkSent}>
          {linkSent ? "Check your email" : "Email me a link"}
        </Button>
      </form>

      <ErrorText error={error} />
    </Page>
  );
}
