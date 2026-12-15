/**
 * Routes. Signing in and accepting an invite work signed out; everything
 * else needs a session and runs inside the chat store.
 */
import type { MeResponse } from "@family-ai/shared";
import { useEffect, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useParams } from "react-router";
import { ApiError, api } from "./lib/api.ts";
import { ChatProvider, useChat } from "./lib/chat-context.tsx";
import { syncPushSubscription } from "./lib/push.ts";
import { startServiceWorker } from "./lib/pwa.ts";
import { NoSelection, SplitLayout } from "./components/SplitLayout.tsx";
import { ConversationViewPage } from "./pages/ConversationView.tsx";
import { GroupInfoPage } from "./pages/GroupInfo.tsx";
import { DeviceLinkPage } from "./pages/DeviceLink.tsx";
import { InvitePage } from "./pages/Invite.tsx";
import { MePage } from "./pages/Me.tsx";
import { NewGroupPage } from "./pages/NewGroup.tsx";
import { AgentPersonaPage } from "./pages/parents/AgentPersona.tsx";
import { ApprovalsPage } from "./pages/parents/Approvals.tsx";
import { AuditPage } from "./pages/parents/Audit.tsx";
import { ChildConversationPage } from "./pages/parents/ChildConversation.tsx";
import { ChildDetailPage } from "./pages/parents/ChildDetail.tsx";
import { FamilyProfilePage } from "./pages/parents/FamilyProfile.tsx";
import { FlaggedPage } from "./pages/parents/Flagged.tsx";
import { MemberSettingsPage } from "./pages/parents/MemberSettings.tsx";
import { MembersPage } from "./pages/parents/Members.tsx";
import { ParentsHomePage } from "./pages/parents/ParentsHome.tsx";
import { SummariesPage } from "./pages/parents/Summaries.tsx";
import { SignInPage } from "./pages/SignIn.tsx";
import { ThreadViewPage } from "./pages/ThreadView.tsx";
import { Page } from "./ui.tsx";

/** The whole app. */
export function App() {
  return (
    <BrowserRouter>
      <ServiceWorker />
      <Routes>
        <Route path="/signin" element={<SignInPage />} />
        <Route path="/invite/:token" element={<InviteRoute />} />
        <Route path="/device/:token" element={<DeviceLinkRoute />} />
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

/** `/device/:token`: a one-time sign-in link for another device. Works signed in or out. */
function DeviceLinkRoute() {
  const { token = "" } = useParams();
  return <DeviceLinkPage token={token} />;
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
        {/* Every signed-in screen shares the split layout (conversation list sidebar when wide). */}
        <Route element={<SplitLayout />}>
          <Route path="/" element={<NoSelection />} />
          <Route path="/c/:id" element={<ConversationViewPage />} />
          <Route path="/c/:id/info" element={<GroupInfoPage />} />
          <Route path="/c/:id/t/:rootId" element={<ThreadViewPage />} />
          <Route path="/new" element={<NewGroupPage />} />
          <Route path="/me" element={<MePage />} />
          {/* Parents' area. `/parents` is fixed: safety-alert notifications link to it. */}
          <Route path="/parents" element={<ParentsOnly><ParentsHomePage /></ParentsOnly>} />
          <Route path="/parents/flagged" element={<ParentsOnly><FlaggedPage /></ParentsOnly>} />
          <Route path="/parents/approvals" element={<ParentsOnly><ApprovalsPage /></ParentsOnly>} />
          <Route path="/parents/summaries" element={<ParentsOnly><SummariesPage /></ParentsOnly>} />
          <Route path="/parents/audit" element={<ParentsOnly><AuditPage /></ParentsOnly>} />
          <Route path="/parents/children/:id" element={<ParentsOnly><ChildDetailPage /></ParentsOnly>} />
          <Route path="/parents/children/:id/c/:conversationId" element={<ParentsOnly><ChildConversationPage /></ParentsOnly>} />
          <Route path="/parents/members" element={<ParentsOnly admin><MembersPage /></ParentsOnly>} />
          <Route path="/parents/members/:id" element={<ParentsOnly admin><MemberSettingsPage /></ParentsOnly>} />
          <Route path="/parents/family" element={<ParentsOnly><FamilyProfilePage /></ParentsOnly>} />
          <Route path="/parents/agent" element={<ParentsOnly><AgentPersonaPage /></ParentsOnly>} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </ChatProvider>
  );
}

/**
 * Shows its children only to parents (and, with `admin`, only to admins);
 * everyone else is sent home. A convenience only: the server refuses these
 * APIs to teens and kids whatever the client does.
 */
function ParentsOnly(props: { admin?: boolean; children: ReactNode }) {
  const me = useChat((s) => s.me);
  if (me.role !== "parent" || (props.admin && !me.isAdmin)) return <Navigate to="/" replace />;
  return <>{props.children}</>;
}
