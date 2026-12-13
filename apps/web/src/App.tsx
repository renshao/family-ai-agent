/**
 * Routes. Signing in and accepting an invite work signed out; everything
 * else needs a session and runs inside the chat store.
 */
import type { MeResponse } from "@family-ai/shared";
import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useParams } from "react-router";
import { ApiError, api } from "./lib/api.ts";
import { ChatProvider } from "./lib/chat-context.tsx";
import { syncPushSubscription } from "./lib/push.ts";
import { startServiceWorker } from "./lib/pwa.ts";
import { ConversationListPage } from "./pages/ConversationList.tsx";
import { ConversationViewPage } from "./pages/ConversationView.tsx";
import { GroupInfoPage } from "./pages/GroupInfo.tsx";
import { InvitePage } from "./pages/Invite.tsx";
import { MePage } from "./pages/Me.tsx";
import { NewGroupPage } from "./pages/NewGroup.tsx";
import { SignInPage } from "./pages/SignIn.tsx";
import { Page } from "./ui.tsx";

/** The whole app. */
export function App() {
  return (
    <BrowserRouter>
      <ServiceWorker />
      <Routes>
        <Route path="/signin" element={<SignInPage />} />
        <Route path="/invite/:token" element={<InviteRoute />} />
        <Route path="*" element={<SignedIn />} />
      </Routes>
    </BrowserRouter>
  );
}

/** Starts the service worker and follows its "open this conversation" requests. */
function ServiceWorker() {
  const navigate = useNavigate();
  useEffect(() => {
    if (import.meta.env.PROD) startServiceWorker((path) => navigate(path));
  }, [navigate]);
  return null;
}

/** The invite page with its token from the URL. */
function InviteRoute() {
  const { token = "" } = useParams();
  return <InvitePage token={token} />;
}

/** Loads the signed-in member (or goes to sign-in), then shows the chat screens. */
function SignedIn() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api<MeResponse>("/api/me")
      .then((member) => {
        setMe(member);
        // Re-link this device's push subscription to whoever is signed in now.
        void syncPushSubscription().catch(() => {});
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) window.location.assign("/signin");
        else setFailed(true);
      });
  }, []);

  if (failed) {
    return (
      <Page title="Can't reach the server">
        <p>Check your connection and try again.</p>
        <button className="text-left text-indigo-600 underline" onClick={() => window.location.reload()}>
          Retry
        </button>
      </Page>
    );
  }
  if (!me) return <div className="h-dvh" aria-busy />;

  return (
    <ChatProvider me={me} onSignedOut={() => window.location.assign("/signin")}>
      <Routes>
        <Route path="/" element={<ConversationListPage />} />
        <Route path="/c/:id" element={<ConversationViewPage />} />
        <Route path="/c/:id/info" element={<GroupInfoPage />} />
        <Route path="/new" element={<NewGroupPage />} />
        <Route path="/me" element={<MePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ChatProvider>
  );
}
