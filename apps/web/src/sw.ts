/**
 * Service worker: makes the app installable and fast to open (precached app
 * shell), shows web push notifications, and opens the right conversation
 * when a notification is tapped.
 *
 * Privacy rule: nothing under `/api/` is ever cached. Messages, session
 * responses and invite previews always come from the network, so a shared or
 * lost device never holds family conversations in a cache.
 */
import { PushPayload } from "@family-ai/shared";
import { clientsClaim } from "workbox-core";
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";

declare const self: ServiceWorkerGlobalScope & {
  /** Build-time list of app-shell files, injected by vite-plugin-pwa. */
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

// Take over immediately on update, so a new version never waits for every tab to close.
void self.skipWaiting();
clientsClaim();

// App shell: built JS/CSS/HTML/icons only (see `globPatterns` in vite.config.ts).
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// Client-side screens (/c/…, /invite/…) load the cached index.html. API paths
// (including magic-link verification and the WebSocket) always go to the network.
registerRoute(new NavigationRoute(createHandlerBoundToURL("/index.html"), { denylist: [/^\/api\//] }));

/** Shows a notification for each push. iOS revokes push for apps that receive pushes silently. */
self.addEventListener("push", (event) => {
  const parsed = PushPayload.safeParse(safeJson(event.data));
  const payload = parsed.success
    ? parsed.data
    : { title: "Family AI", body: "You have a new message.", url: "/", conversationId: null };
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      // One notification per conversation: newer ones replace older ones.
      tag: payload.conversationId ?? undefined,
      data: { url: payload.url },
    }),
  );
});

/** Opens (or focuses) the app on the conversation the notification is about. */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safeAppPath((event.notification.data as { url?: unknown } | null)?.url);
  event.waitUntil(openApp(url));
});

/** Focuses an open window and tells it to navigate, or opens a new one. */
async function openApp(url: string) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const existing = windows[0];
  if (existing) {
    await existing.focus();
    existing.postMessage({ type: "navigate", url });
    return;
  }
  await self.clients.openWindow(url);
}

/** Only same-origin app paths may be opened from a notification. */
function safeAppPath(url: unknown): string {
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : "/";
}

/** Parses push data as JSON, or returns null. */
function safeJson(data: PushMessageData | null): unknown {
  try {
    return data?.json() ?? null;
  } catch {
    return null;
  }
}
