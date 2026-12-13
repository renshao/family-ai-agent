/**
 * What a parent may read of a child's conversation in the dashboard
 * (PLAN.md §5 "Visibility rule", second paragraph; §6.1 `oversight.parentVisibility`).
 *
 * Safety- and privacy-critical. Pure (no I/O) so every rule is unit-tested.
 *
 * The core idea: every message has an OWNER, and only the owner's own
 * `parentVisibility` can reveal it. A teen who chose (or was given)
 * `flagged_only` keeps their privacy even inside a group with a sibling whose
 * setting is `full`, because the sibling's setting only reveals the
 * sibling's own messages.
 *
 * Owner of a message:
 * - a member's message → its sender;
 * - an agent reply or system notice from a turn → the member who triggered
 *   the turn (the reply is the agent talking to them);
 * - an agent or system message without a turn in someone's agent DM → the
 *   DM's owner; anywhere else → no owner (revealed only to those present).
 *
 * Rules for one message (first match wins):
 * 1. `pending` → never shown: it hasn't passed moderation yet.
 * 2. Owner is a teen or kid with
 *    - `full`: shown ("full"), except a message they removed themselves
 *      (`deleted`, PLAN.md §9.3), which is shown only if it was flagged;
 *    - `flagged_only`: shown if the message itself is flagged ("flagged",
 *      even if removed: a removed distress message is exactly what parents
 *      must see), or if it is within {@link CONTEXT_BEFORE} messages before /
 *      {@link CONTEXT_AFTER} after a flagged message with the SAME owner
 *      ("context", unless removed);
 *    - `none`: never revealed by this rule.
 * 3. Otherwise (parent owner, no owner, or the rule above didn't reveal it):
 *    shown only if the reading parent was in the message's audience and it
 *    is `visible` ("present"): they could already read it in the app.
 *
 * None of this ever lets the AGENT see anything: it only decides what a
 * parent reads in the dashboard. The agent's context follows the audience
 * rule alone (see `agent/context.ts`).
 */
import type { MessageStatus, ParentVisibility, RevealReason, Role } from "@family-ai/shared";
import { isMinorRole } from "@family-ai/shared";

/** Messages shown before a flagged one, as context, for `flagged_only` owners. */
export const CONTEXT_BEFORE = 3;

/** Messages shown after a flagged one, as context (usually the agent's reply). */
export const CONTEXT_AFTER = 2;

/** What the rules need to know about one message. */
export type RevealCandidate = {
  /** Message id. */
  id: string;
  /** The message's owner (see the module comment), or null if it has none. */
  ownerId: string | null;
  /** Member ids who were present when it was sent (`messages.audience`). */
  audience: readonly string[];
  /** Its lifecycle state. */
  status: MessageStatus;
  /** Whether it has a flag/block/distress moderation event, or was blocked. */
  flagged: boolean;
};

/** An owner's oversight settings, as of now. */
export type OwnerOversight = {
  /** The owner's role; only teens and kids have parental visibility settings. */
  role: Role;
  /** Their `oversight.parentVisibility`. Ignored for parents. */
  parentVisibility: ParentVisibility;
};

/**
 * Decides, for each message of ONE conversation, whether the reading parent
 * may see its text and why.
 *
 * @param input.readerId The parent reading the dashboard.
 * @param input.messages The conversation's messages, oldest first (positions
 *   matter for context windows).
 * @param input.owners Oversight per owner id. An owner missing from the map
 *   is treated as having no visibility setting (rule 3 only): fail closed.
 * @returns Reveal reason per message id; null means withheld.
 */
export function revealMessages(input: {
  readerId: string;
  messages: readonly RevealCandidate[];
  owners: ReadonlyMap<string, OwnerOversight>;
}): Map<string, RevealReason | null> {
  const { messages, owners } = input;

  // Precompute context positions: for each flagged message whose owner is a
  // `flagged_only` minor, mark the neighbours with the same owner.
  const contextFor = new Set<number>();
  messages.forEach((message, index) => {
    if (!message.flagged || !message.ownerId) return;
    const owner = owners.get(message.ownerId);
    if (!owner || !isMinorRole(owner.role) || owner.parentVisibility !== "flagged_only") return;
    const from = Math.max(0, index - CONTEXT_BEFORE);
    const to = Math.min(messages.length - 1, index + CONTEXT_AFTER);
    for (let i = from; i <= to; i += 1) {
      if (messages[i]!.ownerId === message.ownerId) contextFor.add(i);
    }
  });

  const result = new Map<string, RevealReason | null>();
  messages.forEach((message, index) => {
    result.set(message.id, revealOne(input.readerId, message, index, owners, contextFor));
  });
  return result;
}

/** Applies the rules in the module comment to one message. */
function revealOne(
  readerId: string,
  message: RevealCandidate,
  index: number,
  owners: ReadonlyMap<string, OwnerOversight>,
  contextFor: ReadonlySet<number>,
): RevealReason | null {
  // Rule 1: nothing unmoderated, ever.
  if (message.status === "pending") return null;

  // Rule 2: the owner's own setting, for teens and kids.
  const owner = message.ownerId ? owners.get(message.ownerId) : undefined;
  if (owner && isMinorRole(owner.role)) {
    if (owner.parentVisibility === "full") {
      if (message.status !== "deleted") return "full";
      if (message.flagged) return "flagged";
    } else if (owner.parentVisibility === "flagged_only") {
      if (message.flagged) return "flagged";
      if (contextFor.has(index) && message.status !== "deleted") return "context";
    }
    // `none`: falls through to rule 3 only.
  }

  // Rule 3: the reader was there and it was shown to them in the app anyway.
  if (message.status === "visible" && message.audience.includes(readerId)) return "present";
  return null;
}
