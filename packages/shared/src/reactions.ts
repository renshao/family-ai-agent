/**
 * Emoji reactions on messages: the curated emoji allowlist and the
 * {@link ReactionKey} that identifies one reaction.
 *
 * Why an allowlist instead of any emoji: a reaction is content that reaches
 * kids, and free-form strings would be an unmoderated side channel. Every
 * emoji here is suitable for a 10-year-old, so reactions need no moderation.
 * The server validates against this list at the API boundary; the database
 * deliberately does not, so the list can later become per-family settings.
 *
 * A reaction key is a discriminated union so a second kind (a family's own
 * custom emoji) can be added later without breaking clients: a client
 * renders the kinds it knows and skips the rest.
 */
import { z } from "zod";

/**
 * Every emoji a member may react with, in picker order.
 *
 * Strings are compared exactly, so emoji that need a variation selector are
 * written with it (e.g. "❤️" is U+2764 U+FE0F) and clients must send them
 * from this list, not from the keyboard.
 */
export const REACTION_EMOJI = [
  // Quick reactions (see QUICK_REACTION_EMOJI): keep these first.
  "👍",
  "❤️",
  "😂",
  "😮",
  "😢",
  "🎉",
  // Gestures and signals.
  "👎",
  "👏",
  "🙌",
  "🙏",
  "👋",
  "💪",
  "🤝",
  "👀",
  "✅",
  "❌",
  "❓",
  "💯",
  // Faces.
  "😀",
  "😊",
  "😍",
  "🥰",
  "😎",
  "🤔",
  "😅",
  "🙃",
  "😬",
  "😴",
  "🤗",
  "🥳",
  "🤯",
  "🥺",
  "😱",
  // Things.
  "⭐",
  "✨",
  "🔥",
  "🌈",
  "☀️",
  "🌙",
  "🍕",
  "🍦",
  "🎂",
  "⚽",
  "🏀",
  "🎮",
  "🎵",
  "📚",
  "🐶",
  "🐱",
  "🦄",
  "🚀",
] as const;

/** One emoji from {@link REACTION_EMOJI}. */
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

/** The emoji offered in one tap from the message actions sheet, in order. */
export const QUICK_REACTION_EMOJI = ["👍", "❤️", "😂", "😮", "😢", "🎉"] as const satisfies readonly ReactionEmoji[];

/**
 * Identifies what a reaction is. Today only a curated unicode emoji; a
 * `{ kind: "custom", customEmojiId }` member will be added with custom emoji.
 */
export const ReactionKey = z.discriminatedUnion("kind", [
  z.object({
    /** A curated unicode emoji (`message_reactions.kind = 'unicode'`). */
    kind: z.literal("unicode"),
    /** The emoji; must be exactly one entry of {@link REACTION_EMOJI}. */
    emoji: z.enum(REACTION_EMOJI),
  }),
]);
export type ReactionKey = z.infer<typeof ReactionKey>;

/** Body of `PUT` (add) and `DELETE` (remove) on a message's reactions. */
export const ToggleReactionRequest = z.object({
  /** The reaction to add or remove for the signed-in member. */
  key: ReactionKey,
});
export type ToggleReactionRequest = z.infer<typeof ToggleReactionRequest>;
