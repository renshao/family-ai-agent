/**
 * Web push in the browser: feature detection, the iOS home-screen
 * requirement, and subscribing this device with the server.
 *
 * iOS (16.4+) only offers push to web apps added to the home screen, and only
 * after a user gesture, so the UI asks from a button, never automatically.
 */
import type { PushKeyResponse } from "@family-ai/shared";
import { ApiError, api } from "./api.ts";

/** Where this device stands with push notifications. */
export type PushState =
  /** Browser has no push support (or iOS outside the home-screen app). */
  | "unsupported"
  /** iOS Safari tab: must be added to the home screen first. */
  | "needs-install"
  /** The server has no VAPID keys configured. */
  | "server-disabled"
  /** Supported, not yet asked. */
  | "default"
  /** The member said no; only the device settings can change it now. */
  | "denied"
  /** Subscribed. */
  | "enabled";

/** Whether this is an iPhone/iPad browser (including iPadOS reporting as a Mac). */
export function isIos(): boolean {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

/** Whether the app runs installed (from the home screen) rather than in a browser tab. */
export function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/** Whether the browser can do web push at all right now. */
function hasPushApi(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** Fetches the server's VAPID public key, or null when push is disabled there. */
async function serverKey(): Promise<string | null> {
  try {
    return (await api<PushKeyResponse>("/api/push/key")).publicKey;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** Works out the current push state without prompting the member. */
export async function getPushState(): Promise<PushState> {
  if (!hasPushApi()) return isIos() && !isStandalone() ? "needs-install" : "unsupported";
  if (!(await serverKey())) return "server-disabled";
  if (Notification.permission === "denied") return "denied";
  if (Notification.permission === "default") return "default";
  const registration = await navigator.serviceWorker.ready;
  return (await registration.pushManager.getSubscription()) ? "enabled" : "default";
}

/**
 * Asks for permission (must run inside a tap handler on iOS), subscribes this
 * device and registers it with the server.
 *
 * @returns The resulting state.
 */
export async function enablePush(): Promise<PushState> {
  if (!hasPushApi()) return isIos() && !isStandalone() ? "needs-install" : "unsupported";
  const key = await serverKey();
  if (!key) return "server-disabled";
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "default";

  const registration = await navigator.serviceWorker.ready;
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(key),
    }));
  await api("/api/push/subscriptions", { json: subscription.toJSON() });
  return "enabled";
}

/**
 * Re-registers an existing subscription with the server, e.g. after someone
 * else signed in on this device. Quietly does nothing if there is none.
 */
export async function syncPushSubscription(): Promise<void> {
  if (!hasPushApi() || Notification.permission !== "granted") return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) await api("/api/push/subscriptions", { json: subscription.toJSON() });
}

/** Stops notifications on this device (also used on sign-out). */
export async function disablePush(): Promise<void> {
  if (!hasPushApi()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await api("/api/push/subscriptions", { method: "DELETE", json: { endpoint: subscription.endpoint } }).catch(() => {});
  await subscription.unsubscribe();
}

/** Decodes a base64url VAPID key into the bytes `pushManager.subscribe` expects. */
function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = (value + "=".repeat((4 - (value.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
