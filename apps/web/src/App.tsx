/**
 * Top-level screen picker. Step 0 has three screens, so a path check is
 * enough; a real router arrives with the chat UI (build step 1).
 */
import { HomePage } from "./pages/Home.tsx";
import { InvitePage } from "./pages/Invite.tsx";
import { SignInPage } from "./pages/SignIn.tsx";

export function App() {
  const path = window.location.pathname;

  const invite = /^\/invite\/([^/]+)$/.exec(path);
  if (invite?.[1]) return <InvitePage token={decodeURIComponent(invite[1])} />;
  if (path === "/signin") return <SignInPage />;
  return <HomePage />;
}
