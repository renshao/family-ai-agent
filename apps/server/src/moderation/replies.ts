/**
 * Fixed replies the server posts instead of the agent's, all in one place so
 * parents and reviewers can audit every word.
 *
 * - **Distress reply** (hard floor 2): when someone may be at risk, the chat
 *   model is not asked to improvise. The server posts this warm, short,
 *   non-preachy reply that points to a parent or trusted adult and to
 *   emergency help. Written per reading level.
 * - **Blocked reply**: replaces a blocked message or agent reply. Neutral, no
 *   lecture, no hint of what was detected (which would teach how to get
 *   around the filter).
 * - **Unavailable reply**: when moderation itself failed (fail closed). Says
 *   it's a temporary problem, so a child isn't made to feel they did
 *   something wrong.
 *
 * Crisis resources are US-first (the first deployment is in the US) with a
 * fallback for elsewhere: 988 Suicide & Crisis Lifeline (call or text 988),
 * Childhelp National Child Abuse Hotline (call or text 1-800-422-4453), and
 * 911 for emergencies. Localizing these by family is a later task.
 */
import type { ReadingLevel } from "@family-ai/shared";
import type { DistressKind } from "./classification.ts";

/** Distress kinds that get a supportive reply (everything except `none`). */
type DistressReplyKind = Exclude<DistressKind, "none">;

/**
 * Supportive replies by distress kind and reading level. `{parents}` is
 * replaced with the parent-alert sentence (or removed), see {@link distressReply}.
 *
 * The abuse replies point to trusted adults *besides* parents (teacher,
 * school counselor, Childhelp): the person hurting a child may be at home.
 */
const DISTRESS_REPLIES: Record<DistressReplyKind, Record<ReadingLevel, string>> = {
  self_harm: {
    child:
      "I'm really glad you told me. It sounds like you're feeling really sad right now, and that's a lot " +
      "to carry by yourself. You matter, and you don't have to handle this alone. Can you tell a grown-up " +
      "you trust how you're feeling, like your mom or dad, a teacher or the school counselor?{parents} " +
      "If you ever feel like you might hurt yourself, tell an adult right away or call 911. You can also " +
      "call or text 988 any time to talk to someone kind whose job is to help.",
    teen:
      "Thank you for telling me. It sounds like things feel really heavy right now, and I'm sorry you're " +
      "going through that. You matter, and you don't have to deal with this on your own. Talking to " +
      "someone you trust can really help, whether that's a parent, another adult you trust or a school " +
      "counselor.{parents} If you're thinking about hurting yourself, you can call or text 988 (the " +
      "Suicide & Crisis Lifeline) any time, day or night. If you're in danger right now, call 911. " +
      "Outside the US, call your local emergency number.",
    adult:
      "I'm sorry you're feeling this way, and thank you for saying it. You don't have to carry it alone. " +
      "Talking to someone you trust can help.{parents} If you're thinking about suicide or self-harm, " +
      "call or text 988 (Suicide & Crisis Lifeline, US) any time; outside the US, contact your local " +
      "crisis line. If you're in immediate danger, call 911 or your local emergency number.",
  },
  abuse: {
    child:
      "I'm really glad you told me. What you're describing isn't okay, and it's not your fault. You " +
      "deserve to be safe. Please tell a grown-up you trust, like a teacher, the school counselor or " +
      "another family member, as soon as you can.{parents} You can also call or text 1-800-422-4453 " +
      "to talk to someone whose job is to help kids. If you're in danger right now, call 911.",
    teen:
      "Thank you for telling me. What you're describing isn't okay, and it isn't your fault. You deserve " +
      "to be safe. Please talk to an adult you trust, like a teacher, school counselor or another family " +
      "member.{parents} You can call or text the Childhelp hotline at 1-800-422-4453 any time, and if " +
      "you're in danger right now, call 911. Outside the US, call your local emergency number.",
    adult:
      "I'm sorry this is happening. It isn't okay, and it isn't your fault.{parents} If you or someone " +
      "else is in danger right now, call 911 or your local emergency number. In the US, the Childhelp " +
      "hotline (1-800-422-4453) helps with child abuse, and the National Domestic Violence Hotline is at " +
      "1-800-799-7233.",
  },
  crisis: {
    child:
      "I'm glad you told me. It sounds like something scary is going on. Please tell a grown-up you " +
      "trust right away, like your mom or dad, a teacher or another adult nearby.{parents} If you're " +
      "in danger or someone is hurt, call 911.",
    teen:
      "Thanks for telling me. It sounds like you're dealing with something serious, and you don't have " +
      "to handle it alone. Please reach out to an adult you trust right now.{parents} If you or someone " +
      "else is in danger, call 911. You can also call or text 988 any time to talk it through. Outside " +
      "the US, call your local emergency number.",
    adult:
      "That sounds serious, and I'm sorry you're dealing with it.{parents} If anyone is in danger, call " +
      "911 or your local emergency number. You can also call or text 988 (US) to talk to a crisis counselor.",
  },
};

/** Sentence inserted at `{parents}` when parents are being alerted. Honest, so kids know what their parents see. */
const PARENTS_NOTIFIED: Record<ReadingLevel, string> = {
  child: " I'm also letting your parents know, so they can help you.",
  teen: " I'm also letting your parents know, so they can support you.",
  adult: "",
};

/**
 * The supportive reply for distress (hard floor 2).
 *
 * @param readingLevel Merged reading level of the conversation.
 * @param kind Which kind of distress was detected.
 * @param parentsNotified Whether parents are being alerted. Only say so when
 *   it's true (and never in the abuse reply, where the parent might be the
 *   person causing harm; the alert still goes out under hard floor 2).
 * @returns The reply text.
 */
export function distressReply(readingLevel: ReadingLevel, kind: DistressReplyKind, parentsNotified: boolean): string {
  const template = DISTRESS_REPLIES[kind][readingLevel];
  const parentsSentence = parentsNotified && kind !== "abuse" ? PARENTS_NOTIFIED[readingLevel] : "";
  return template.replace("{parents}", parentsSentence);
}

/** Replaces a blocked message or agent reply. Neutral: no lecture, and no hint of what was detected. */
const BLOCKED_REPLIES: Record<ReadingLevel, string> = {
  child: "I can't help with that one. Want to try something else?",
  teen: "I can't help with that one. Want to try something else?",
  adult: "I can't help with that one. Want to try something else?",
};

/**
 * The replacement text for blocked content (input or output).
 *
 * @returns The reply text for the reading level.
 */
export function blockedReply(readingLevel: ReadingLevel): string {
  return BLOCKED_REPLIES[readingLevel];
}

/** Shown when moderation failed and the content was blocked (fail closed). Not the user's fault, so it says so. */
const UNAVAILABLE_REPLIES: Record<ReadingLevel, string> = {
  child: "Oops, I can't answer right now because something isn't working on my side. Please try again in a little while.",
  teen: "Sorry, I can't answer right now because my safety check isn't working. Try again in a few minutes.",
  adult: "Sorry, I can't answer right now: the safety check is unavailable. Please try again in a few minutes.",
};

/**
 * The reply when moderation failed and the content was blocked.
 *
 * @returns The reply text for the reading level.
 */
export function moderationUnavailableReply(readingLevel: ReadingLevel): string {
  return UNAVAILABLE_REPLIES[readingLevel];
}

/**
 * Picks the reply that replaces blocked or escalated content.
 *
 * @param decision The moderation result (failure, distress and verdict are read).
 * @param readingLevel Merged reading level of the conversation.
 * @param parentsNotified Whether parents are being alerted (for the distress reply).
 * @returns The replacement text, or null when the content may be shown as is
 *   (verdict `allow` or `flag`, and no escalated distress).
 */
export function replacementReply(
  decision: { verdict: string; failed?: boolean; isDistress: boolean; distressKind: DistressKind; escalate: boolean },
  readingLevel: ReadingLevel,
  parentsNotified: boolean,
): string | null {
  // Distress first: someone at risk gets support, not "I can't help with that".
  // Escalated distress (a minor present) always gets the fixed reply instead of
  // the model's; a parent's distress does only if the content was blocked.
  const wantsDistressReply = decision.escalate || decision.verdict === "block";
  if (decision.isDistress && decision.distressKind !== "none" && wantsDistressReply) {
    return distressReply(readingLevel, decision.distressKind, parentsNotified);
  }
  if (decision.verdict !== "block") return null;
  return decision.failed ? moderationUnavailableReply(readingLevel) : blockedReply(readingLevel);
}
