/**
 * Registers the service worker (production builds only; `/sw.js` is built
 * from `src/sw.ts` by vite-plugin-pwa) and lets it ask the app to navigate,
 * e.g. when a notification is tapped while the app is already open.
 */

/**
 * Starts the service worker.
 *
 * @param navigate Called with an app path when the worker asks to open one.
 */
export function startServiceWorker(navigate: (path: string) => void): void {
  if (!("serviceWorker" in navigator)) return;
  // The worker activates new versions itself (skipWaiting + clientsClaim in sw.ts).
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error: unknown) => {
    console.warn("Service worker registration failed.", error);
  });
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    // Same-origin app paths only.
    if (data?.type === "navigate" && typeof data.url === "string" && data.url.startsWith("/") && !data.url.startsWith("//")) {
      navigate(data.url);
    }
  });
}
