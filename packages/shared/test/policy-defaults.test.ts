/** Role defaults (PLAN.md §6.5) must satisfy the policy schema and be safe to mutate. */
import { describe, expect, it } from "vitest";
import { ROLES } from "../src/enums.ts";
import { PolicyConfig } from "../src/policy.ts";
import { defaultPolicyConfig } from "../src/policy-defaults.ts";

describe("defaultPolicyConfig", () => {
  it.each(ROLES)("returns a valid config for %s", (role) => {
    expect(PolicyConfig.safeParse(defaultPolicyConfig(role)).success).toBe(true);
  });

  it("returns an independent copy each time", () => {
    const first = defaultPolicyConfig("kid");
    first.tools.domainAllowlist.push("example.com");
    first.access.quietHours.mon = null;
    expect(defaultPolicyConfig("kid").tools.domainAllowlist).not.toContain("example.com");
    expect(defaultPolicyConfig("kid").access.quietHours.mon).not.toBeNull();
  });
});
