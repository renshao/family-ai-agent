/**
 * "Me" / settings screen: who you are, notifications on this device, adding
 * another device (a one-time sign-in link) or a passkey, inviting family members (admins), and signing out. Teens and
 * kids also see what their parents can see, their limits, and ways to ask
 * for more time or a new handle; parents get a link to the parents' area.
 */
import { ROLES, isMinorRole, type CreateInviteResponse, type Role } from "@family-ai/shared";
import { ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { useEffect, useState, type FormEvent } from "react";
import { DeviceLinkMaker } from "../components/DeviceLinkMaker.tsx";
import { MyOversight } from "../components/MyOversight.tsx";
import { Screen } from "../components/Screen.tsx";
import { Avatar } from "../components/ui/avatar.tsx";
import { Button, buttonVariants } from "../components/ui/button.tsx";
import { Input, Label } from "../components/ui/input.tsx";
import { ApiError, api } from "../lib/api.ts";
import { authClient } from "../lib/auth-client.ts";
import { useChat, useDirectoryIndex } from "../lib/chat-context.tsx";
import { disablePush, enablePush, getPushState, isIos, type PushState } from "../lib/push.ts";

/** The settings screen. */
export function MePage() {
  const me = useChat((s) => s.me);
  const directoryIndex = useDirectoryIndex();

  async function signOut() {
    // Stop this device's notifications first, so the next person to use it
    // doesn't receive this member's messages.
    await disablePush().catch(() => {});
    await authClient.signOut();
    window.location.assign("/signin");
  }

  return (
    <Screen title="Me" back="/">
      <div className="flex flex-col gap-6 p-4">
        <div className="flex items-center gap-4">
          <Avatar entry={directoryIndex.get(me.id)} size="lg" />
          <div>
            <p className="text-lg font-semibold">{me.displayName}</p>
            <p className="text-neutral-600">
              @{me.handle} · {me.role}
              {me.isAdmin ? " · admin" : ""} · {me.familyName}
            </p>
          </div>
        </div>
        {isMinorRole(me.role) && <MyOversight />}
        {me.role === "parent" && (
          <Link to="/parents" className={buttonVariants({ variant: "outline" })}>
            <ShieldCheck className="size-5" aria-hidden /> Parents' area
          </Link>
        )}
        <Notifications />
        {me.isAdmin && <InviteForm />}
        <AddDevice minor={isMinorRole(me.role)} />
        <AddPasskey />
        <Button variant="outline" onClick={signOut}>
          Sign out
        </Button>
      </div>
    </Screen>
  );
}

/** Explains and toggles push notifications on this device. */
function Notifications() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getPushState()
      .then(setState)
      .catch(() => setState("unsupported"));
  }, []);

  const explanation: Record<PushState, string> = {
    unsupported: "This browser can't show notifications.",
    "needs-install": "On iPhone, add this app to your home screen first: tap Share, then Add to Home Screen. Then open it from there.",
    "server-disabled": "Notifications aren't set up on this server yet.",
    default: "Get a notification when someone messages you.",
    denied: isIos()
      ? "Notifications are blocked. Turn them on in Settings → Notifications → Family."
      : "Notifications are blocked in your browser settings for this site.",
    enabled: "Notifications are on for this device.",
  };

  return (
    <section className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-4">
      <h2 className="font-semibold">Notifications</h2>
      {state && <p className="text-sm text-neutral-600">{explanation[state]}</p>}
      {state === "default" && (
        <Button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setState(await enablePush().catch((): PushState => "default"));
            setBusy(false);
          }}
        >
          Turn on notifications
        </Button>
      )}
      {state === "enabled" && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await disablePush();
            setState(await getPushState());
            setBusy(false);
          }}
        >
          Turn off on this device
        </Button>
      )}
    </section>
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
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-2xl border border-neutral-200 p-4">
      <h2 className="font-semibold">Invite a family member</h2>
      <Label text="Role">
        <select
          className="min-h-11 rounded-xl border border-neutral-300 bg-white px-3 text-base font-normal"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </Label>
      <Label text="Handle">
        <Input required autoCapitalize="none" autoCorrect="off" value={handle} onChange={(e) => setHandle(e.target.value)} />
      </Label>
      <Label text="Display name">
        <Input required value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </Label>
      <Button type="submit">Create invite link</Button>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {result && (
        <div className="flex flex-col gap-2 text-sm">
          <p>Send this link to them. It works once and expires {new Date(result.expiresAt).toLocaleString()}.</p>
          <Input readOnly className="font-mono text-xs" value={result.inviteUrl} />
          <Button type="button" variant="secondary" onClick={() => navigator.clipboard.writeText(result.inviteUrl)}>
            Copy link
          </Button>
        </div>
      )}
    </form>
  );
}

/**
 * "Add another device": a one-time link (and QR code) that signs another
 * device in as you, so it can save its own passkey. For teens and kids the
 * parents are told when it's used, and the screen says so up front.
 */
function AddDevice(props: { minor: boolean }) {
  return (
    <section className="flex flex-col gap-2 rounded-2xl border border-neutral-200 p-4">
      <h2 className="font-semibold">Add another device</h2>
      <p className="text-sm text-neutral-600">
        Use Family AI on your phone or another computer too. Make a link here, open it there, and save a passkey on
        that device.
        {props.minor ? " Your parents get a notice when a new device is added." : ""}
      </p>
      <DeviceLinkMaker endpoint="/api/device-links" buttonLabel="Make a sign-in link" forWhom="you" />
    </section>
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
      <Button variant="outline" onClick={add}>
        Add a passkey on this device
      </Button>
      {message && <p className="text-sm text-neutral-600">{message}</p>}
    </div>
  );
}
