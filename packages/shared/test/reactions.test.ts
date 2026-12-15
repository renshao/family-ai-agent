/** The reaction emoji allowlist and the ReactionKey / ToggleReactionRequest schemas. */
import { describe, expect, it } from "vitest";
import {
  QUICK_REACTION_EMOJI,
  REACTION_EMOJI,
  ReactionKey,
  ToggleReactionRequest,
} from "../src/reactions.ts";

describe("REACTION_EMOJI", () => {
  it("lists each emoji once", () => {
    expect(new Set(REACTION_EMOJI).size).toBe(REACTION_EMOJI.length);
  });

  it("starts with the quick reactions, in the same order", () => {
    expect(REACTION_EMOJI.slice(0, QUICK_REACTION_EMOJI.length)).toEqual([...QUICK_REACTION_EMOJI]);
  });

  it("holds only short emoji strings, never text", () => {
    for (const emoji of REACTION_EMOJI) {
      expect(emoji).toMatch(/^\p{Extended_Pictographic}️?$/u);
    }
  });
});

describe("ReactionKey", () => {
  it("accepts an allowlisted unicode emoji", () => {
    expect(ReactionKey.parse({ kind: "unicode", emoji: "👍" })).toEqual({ kind: "unicode", emoji: "👍" });
  });

  it("rejects emoji outside the allowlist", () => {
    expect(ReactionKey.safeParse({ kind: "unicode", emoji: "🍆" }).success).toBe(false);
  });

  it("rejects text posing as an emoji", () => {
    expect(ReactionKey.safeParse({ kind: "unicode", emoji: "👍 hi" }).success).toBe(false);
  });

  it("matches strings exactly, so a heart without its variation selector is rejected", () => {
    expect(ReactionKey.safeParse({ kind: "unicode", emoji: "❤" }).success).toBe(false);
    expect(ReactionKey.safeParse({ kind: "unicode", emoji: "❤️" }).success).toBe(true);
  });

  it("rejects kinds that don't exist yet", () => {
    expect(
      ReactionKey.safeParse({ kind: "custom", customEmojiId: "0190a000-0000-7000-8000-000000000001" }).success,
    ).toBe(false);
  });
});

describe("ToggleReactionRequest", () => {
  it("wraps a reaction key", () => {
    expect(ToggleReactionRequest.parse({ key: { kind: "unicode", emoji: "🎉" } })).toEqual({
      key: { kind: "unicode", emoji: "🎉" },
    });
  });

  it("rejects a bare emoji string", () => {
    expect(ToggleReactionRequest.safeParse({ key: "🎉" }).success).toBe(false);
  });
});
