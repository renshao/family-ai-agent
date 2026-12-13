/**
 * Thin wrapper around the `web-push` library, so the rest of the server
 * depends on a small {@link PushSend} function that tests can replace with a
 * fake (tests must never reach a real push service).
 */
import { sendNotification } from "web-push";
import type { Config } from "../config.ts";

/** A device subscription as stored in `push_subscriptions`. */
export type PushTarget = {
  /** Push service URL for the device. */
  endpoint: string;
  /** Encryption keys from the browser. */
  keys: {
    /** Device public key (base64url). */
    p256dh: string;
    /** Device auth secret (base64url). */
    auth: string;
  };
};

/**
 * Delivers one encrypted payload to one device.
 *
 * @throws An error with a numeric `statusCode` when the push service refuses
 *   it; 404 and 410 mean the subscription is gone and should be deleted.
 */
export type PushSend = (target: PushTarget, payload: string) => Promise<void>;

/**
 * How long a push service should keep trying to deliver a notification to an
 * offline device, in seconds. After an hour a chat notification is stale.
 */
const PUSH_TTL_SECONDS = 60 * 60;

/**
 * Builds the real sender from the VAPID settings.
 *
 * @returns The sender, or null when VAPID keys are not configured: push is
 *   then disabled and the rest of the app works without it.
 */
export function createWebPushSend(config: Config): PushSend | null {
  if (!config.VAPID_PUBLIC_KEY || !config.VAPID_PRIVATE_KEY) return null;
  const vapidDetails = {
    // Push services (Apple's included) require a mailto: or https: contact.
    subject: config.VAPID_SUBJECT ?? config.PUBLIC_URL,
    publicKey: config.VAPID_PUBLIC_KEY,
    privateKey: config.VAPID_PRIVATE_KEY,
  };
  return async (target, payload) => {
    await sendNotification(target, payload, {
      vapidDetails,
      TTL: PUSH_TTL_SECONDS,
      urgency: "normal",
    });
  };
}

/** Whether a push failure means the subscription no longer exists (404 Not Found or 410 Gone). */
export function isGoneError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return false;
  const status = (error as { statusCode: unknown }).statusCode;
  return status === 404 || status === 410;
}
