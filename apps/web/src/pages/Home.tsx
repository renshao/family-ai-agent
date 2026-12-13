/**
 * Signed-in home screen for step 0: who you are, sign-out, adding a passkey
 * on another device, and (for admins) inviting family members. The chat UI
 * replaces this in build step 1.
 */
import { ROLES, type CreateInviteResponse, type MeResponse, type Role } from "@family-ai/shared";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError, api } from "../lib/api.ts";
import { authClient } from "../lib/auth-client.ts";
import { Button, ErrorText, Field, Page } from "../ui.tsx";

export function HomePage() {
  const [me, setMe] = useState<MeResponse | null>(null);

  // Load the signed-in member; anyone signed out goes to the sign-in screen.
  useEffect(() => {
    api<MeResponse>("/api/me")
      .then(setMe)
      .catch(() => window.location.assign("/signin"));
  }, []);

  async function signOut() {
    await authClient.signOut();
    window.location.assign("/signin");
  }

  if (!me) return <Page title="Loading…">{null}</Page>;

  return (
    <Page title={`Hi, ${me.displayName}`}>
      <p className="text-neutral-600">
        @{me.handle} · {me.role}
        {me.isAdmin ? " · admin" : ""} · {me.familyName}
      </p>
      {me.isAdmin && <InviteForm />}
      <AddPasskey />
      <Button variant="secondary" onClick={signOut}>
        Sign out
      </Button>
    </Page>
  );
}

/** Admin form that creates an invite link for a new family member. */
function InviteForm() {
  const [role, setRole] = useState<Role>("kid");
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [result, setResult] = useState<CreateInviteResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setResult(null);
    try {
      setResult(await api<CreateInviteResponse>("/api/invites", { json: { role, handle, displayName } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't create the invite.");
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-xl border border-neutral-200 p-4">
      <h2 className="font-semibold">Invite a family member</h2>
      <label className="flex flex-col gap-1 text-sm font-medium">
        Role
        <select
          className="rounded-lg border border-neutral-300 px-3 py-2 text-base font-normal"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <Field label="Handle" required value={handle} onChange={(e) => setHandle(e.target.value)} />
      <Field label="Display name" required value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      <Button type="submit">Create invite link</Button>
      <ErrorText error={error} />
      {result && (
        <div className="flex flex-col gap-2 text-sm">
          <p>Send this link to them. It works once and expires {new Date(result.expiresAt).toLocaleString()}.</p>
          <input readOnly className="rounded border px-2 py-1 font-mono text-xs" value={result.inviteUrl} />
          <Button type="button" variant="secondary" onClick={() => navigator.clipboard.writeText(result.inviteUrl)}>
            Copy link
          </Button>
        </div>
      )}
    </form>
  );
}

/** Registers an extra passkey, e.g. when a member starts using a new device. */
function AddPasskey() {
  const [message, setMessage] = useState<string | null>(null);

  async function add() {
    const { error } = await authClient.passkey.addPasskey();
    setMessage(error ? (error.message ?? "The passkey wasn't saved.") : "Passkey saved.");
  }

  return (
    <div className="flex flex-col gap-2">
      <Button variant="secondary" onClick={add}>
        Add a passkey on this device
      </Button>
      {message && <p className="text-sm text-neutral-600">{message}</p>}
    </div>
  );
}
