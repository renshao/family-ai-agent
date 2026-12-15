/**
 * Reaction helpers (src/lib/reactions.ts): optimistic add and remove keep
 * the server's ordering rules, and unknown reaction kinds are skipped.
 */
import type { MessageReaction, ReactionKey } from "@family-ai/shared";
import { describe, expect, it } from "vitest";
import { addMyReaction, hasReacted, removeMyReaction, renderableReactions } from "../src/lib/reactions.ts";

const ME = "0193b1d2-0000-7000-8000-000000000001";
const MOM = "0193b1d2-0000-7000-8000-000000000002";
const THUMBS: ReactionKey = { kind: "unicode", emoji: "👍" };
const HEART: ReactionKey = { kind: "unicode", emoji: "❤️" };

describe("addMyReaction", () => {
  it("joins an existing reaction, after the people already on it", () => {
    const before: MessageReaction[] = [{ key: THUMBS, userIds: [MOM] }];
    expect(addMyReaction(before, THUMBS, ME)).toEqual([{ key: THUMBS, userIds: [MOM, ME] }]);
    // The input is not mutated (store state is immutable).
    expect(before).toEqual([{ key: THUMBS, userIds: [MOM] }]);
  });

  it("adds a new reaction at the end, and is idempotent", () => {
    const before: MessageReaction[] = [{ key: THUMBS, userIds: [MOM] }];
    const after = addMyReaction(before, HEART, ME);
    expect(after).toEqual([{ key: THUMBS, userIds: [MOM] }, { key: HEART, userIds: [ME] }]);
    expect(addMyReaction(after, HEART, ME)).toEqual(after);
    expect(hasReacted(after, HEART, ME)).toBe(true);
    expect(hasReacted(after, THUMBS, ME)).toBe(false);
  });
});

describe("removeMyReaction", () => {
  it("removes only my entry, and drops a reaction nobody has left", () => {
    const before: MessageReaction[] = [
      { key: THUMBS, userIds: [MOM, ME] },
      { key: HEART, userIds: [ME] },
    ];
    expect(removeMyReaction(before, THUMBS, ME)).toEqual([{ key: THUMBS, userIds: [MOM] }, { key: HEART, userIds: [ME] }]);
    expect(removeMyReaction(before, HEART, ME)).toEqual([{ key: THUMBS, userIds: [MOM, ME] }]);
  });
});

describe("renderableReactions", () => {
  it("skips kinds this client doesn't know instead of failing", () => {
    const fromNewerServer = [
      { key: THUMBS, userIds: [MOM] },
      { key: { kind: "custom", customEmojiId: "x" }, userIds: [MOM] },
    ] as unknown as MessageReaction[];
    expect(renderableReactions(fromNewerServer)).toEqual([{ key: THUMBS, userIds: [MOM] }]);
  });
});
