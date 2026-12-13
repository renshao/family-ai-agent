/**
 * Parent alerts for moderation events: when to alert (`shouldAlertParents`),
 * how (`ParentNotifier`, injected by the caller), and recording that it
 * happened (`alertParents` sets `parent_notified_at`).
 *
 * Hard floor 2 (PLAN.md §6.4): a teen's or kid's distress always alerts their
 * parents, whatever `oversight.notifyParentOn` and `parentVisibility` say.
 * It is checked first and cannot be configured away, because the cost of a
 * missed alert (a child at risk, alone) far outweighs an unwanted one.
 *
 * The push implementation of `ParentNotifier` is built with web push (step 1);
 * this module only defines the interface, a console notifier for development
 * and a recording fake for tests.
 */
import type { NotifyParentOn, OversightConfig, ModerationAction, Role } from "@family-ai/shared";
import type { DbOrTx } from "../db/client.ts";
import { markParentNotified } from "./audit.ts";
import { describeError } from "./classify.ts";
import { isMinorRole } from "./decide.ts";

/** One alert to a member's parents. */
export type ParentAlert = {
  /** Family of the member; parents are looked up within it. */
  familyId: string;
  /** The teen or kid the alert is about. */
  subjectUserId: string;
  /** The `moderation_events` row that triggered the alert, so the dashboard can link to it. */
  eventId: string;
  /** Short, non-graphic reason for the parent, e.g. "Possible distress (self-harm)". Never quotes the content. */
  reason: string;
  /** True for distress alerts, which are sent with high priority. */
  isDistress: boolean;
};

/** Sends alerts to a member's parents (push, email…). Injected by the caller. */
export type ParentNotifier = {
  /**
   * Alerts the parents of `alert.subjectUserId`.
   *
   * @throws When the alert could not be delivered; `alertParents` catches it
   *   and leaves `parent_notified_at` unset.
   */
  notifyParents(alert: ParentAlert): Promise<void>;
};

/** A notifier that only writes to the server log. For development, before push is wired up. */
export const consoleParentNotifier: ParentNotifier = {
  async notifyParents(alert) {
    // Ids and the reason only: never log the content itself.
    console.warn(
      `[parent alert] family=${alert.familyId} subject=${alert.subjectUserId} event=${alert.eventId} ` +
        `distress=${alert.isDistress} reason=${alert.reason}`,
    );
  },
};

/** A notifier that records alerts instead of sending them, for tests. Set `fail` to simulate delivery errors. */
export function recordingParentNotifier(): ParentNotifier & { alerts: ParentAlert[]; fail: boolean } {
  const notifier = {
    alerts: [] as ParentAlert[],
    fail: false,
    async notifyParents(alert: ParentAlert) {
      if (notifier.fail) throw new Error("simulated notifier failure");
      notifier.alerts.push(alert);
    },
  };
  return notifier;
}

/** Inputs for {@link shouldAlertParents}. */
export type AlertCheck = {
  /** Role of the member the content concerns. Only teens and kids have parents to alert. */
  subjectRole: Role;
  /**
   * That member's own oversight settings (not merged). Only `notifyParentOn`
   * is read: `parentVisibility` governs what parents can read in the
   * dashboard, not alerts.
   */
  oversight: Pick<OversightConfig, "notifyParentOn">;
  /** The moderation verdict. */
  verdict: ModerationAction;
  /** Whether distress was detected. */
  isDistress: boolean;
  /** Whether the check failed (closed). Failures are outages, not something the child did. */
  failed?: boolean;
};

/**
 * Lowest verdict that alerts, per `notifyParentOn` setting. `distress` means
 * only distress alerts, so no verdict reaches it.
 */
const ALERT_THRESHOLD: Record<NotifyParentOn, ModerationAction | null> = {
  distress: null,
  block: "block",
  flag: "flag",
};

/**
 * Decides whether parents get an alert for one moderation event.
 *
 * Rules, in order:
 *  1. Parents have no parents to alert: never for a parent subject.
 *  2. Hard floor 2: distress of a teen or kid → always alert, ignoring
 *     `notifyParentOn` and `parentVisibility` (even `none`).
 *  3. A failed (fail-closed) check doesn't alert: it is a moderator outage,
 *     not the child's behaviour, and would flood parents during an outage.
 *     It is still visible in the audit log as `moderator_model = "error"`.
 *  4. Otherwise follow `notifyParentOn`: `flag` alerts on flag and block,
 *     `block` on block only, `distress` on nothing else.
 *
 * @returns True when parents should be alerted.
 */
export function shouldAlertParents(check: AlertCheck): boolean {
  if (!isMinorRole(check.subjectRole)) return false;
  // Hard floor 2: unconditional for minors; see the module comment.
  if (check.isDistress) return true;
  if (check.failed) return false;
  const threshold = ALERT_THRESHOLD[check.oversight.notifyParentOn];
  if (threshold === null) return false;
  return check.verdict === "block" || (threshold === "flag" && check.verdict === "flag");
}

/**
 * Sends a parent alert and, if it was delivered, sets `parent_notified_at`
 * on the event.
 *
 * Never throws: a turn must still post its (supportive or replacement) reply
 * when the alert fails. A failed alert leaves `parent_notified_at` null, so
 * the dashboard shows it as undelivered and a retry job can find it.
 *
 * @returns True if the alert was delivered and recorded.
 */
export async function alertParents(db: DbOrTx, notifier: ParentNotifier, alert: ParentAlert): Promise<boolean> {
  try {
    await notifier.notifyParents(alert);
  } catch (error) {
    console.error(`[parent alert] delivery failed for event ${alert.eventId}: ${describeError(error)}`);
    return false;
  }
  try {
    return await markParentNotified(db, { familyId: alert.familyId, eventId: alert.eventId });
  } catch (error) {
    console.error(`[parent alert] sent but not recorded for event ${alert.eventId}: ${describeError(error)}`);
    return false;
  }
}

/**
 * A short, non-graphic alert reason for parents, built from the decision.
 * Never includes the content itself: the parent opens the dashboard for that.
 *
 * @returns E.g. "Possible distress (self-harm)" or "Blocked message: violence, profanity".
 */
export function alertReason(input: {
  verdict: ModerationAction;
  isDistress: boolean;
  distressKind: string;
  matchedCategories: Record<string, number>;
}): string {
  if (input.isDistress) return `Possible distress (${input.distressKind.replace("_", "-")})`;
  const names = Object.keys(input.matchedCategories).filter((name) => !name.startsWith("distress:"));
  const label = input.verdict === "block" ? "Blocked message" : "Flagged message";
  return names.length > 0 ? `${label}: ${names.join(", ")}` : label;
}
