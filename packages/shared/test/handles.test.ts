/** Handle format rules (PLAN.md §5). */
import { describe, expect, it } from "vitest";
import { HandleSchema } from "../src/handles.ts";

describe("HandleSchema", () => {
  it.each(["mia", "mia_10", "ab", "a".repeat(20)])("accepts %s", (handle) => {
    expect(HandleSchema.parse(handle)).toBe(handle);
  });

  it("normalizes case and surrounding spaces", () => {
    expect(HandleSchema.parse("  Mia_10 ")).toBe("mia_10");
  });

  it.each([
    ["too short", "a"],
    ["too long", "a".repeat(21)],
    ["starts with a digit", "1mia"],
    ["starts with underscore", "_mia"],
    ["has a dash", "mia-k"],
    ["has a leading @", "@mia"],
    ["has a non-ASCII letter", "zoë"],
  ])("rejects a handle that %s", (_reason, handle) => {
    expect(HandleSchema.safeParse(handle).success).toBe(false);
  });

  it.each(["everyone", "here", "all", "admin", "parents", "system", "agent", "ai", "Admin"])(
    "rejects reserved handle %s",
    (handle) => {
      expect(HandleSchema.safeParse(handle).success).toBe(false);
    },
  );
});
