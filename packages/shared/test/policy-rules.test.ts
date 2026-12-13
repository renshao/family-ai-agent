/**
 * Policy rules (src/policy-rules.ts): orderings, hard floors (PLAN.md §6.4),
 * the runtime clamp, the merge rules (§6.2) and the parent-visibility sentence.
 */
import { describe, expect, it } from "vitest";
import { ROLES, type Role } from "../src/enums.ts";
import type { EffectivePolicy, PolicyConfig } from "../src/policy.ts";
import { DEFAULT_KID_DOMAIN_ALLOWLIST, defaultPolicyConfig } from "../src/policy-defaults.ts";
import {
  clampToHardFloors,
  describeParentVisibility,
  domainCovers,
  intersectDomainAllowlists,
  isDomainAllowed,
  isMinorRole,
  lowestCalendarLevel,
  mergePolicies,
  mostRestrictiveRole,
  mustEscalateDistress,
  mustModerateReplies,
  parsePolicyForRole,
  policyViolationsForRole,
  strictestAction,
  strictestPreset,
  strictestTutorMode,
  strictestWebSearchMode,
  type PolicyMember,
} from "../src/policy-rules.ts";

/** A member with the role default, optionally modified. */
function member(userId: string, role: Role, edit?: (config: PolicyConfig) => void): PolicyMember {
  const config = defaultPolicyConfig(role);
  edit?.(config);
  return { userId, role, config };
}

describe("orderings", () => {
  it("strictestAction: allow < flag < block", () => {
    expect(strictestAction("allow")).toBe("allow");
    expect(strictestAction("allow", "flag")).toBe("flag");
    expect(strictestAction("block", "allow", "flag")).toBe("block");
  });

  it("strictestWebSearchMode: open < safe < allowlist < off", () => {
    expect(strictestWebSearchMode("open", "safe")).toBe("safe");
    expect(strictestWebSearchMode("safe", "allowlist")).toBe("allowlist");
    expect(strictestWebSearchMode("allowlist", "off", "open")).toBe("off");
  });

  it("lowestCalendarLevel: none < read < propose < write", () => {
    expect(lowestCalendarLevel("write", "propose")).toBe("propose");
    expect(lowestCalendarLevel("write", "read", "propose")).toBe("read");
    expect(lowestCalendarLevel("none", "write")).toBe("none");
  });

  it("strictestTutorMode: off < guide < strict", () => {
    expect(strictestTutorMode("off", "guide")).toBe("guide");
    expect(strictestTutorMode("strict", "off")).toBe("strict");
  });

  it("mostRestrictiveRole: parent < teen < kid", () => {
    expect(mostRestrictiveRole("parent", "teen")).toBe("teen");
    expect(mostRestrictiveRole("teen", "kid", "parent")).toBe("kid");
    expect(mostRestrictiveRole("parent")).toBe("parent");
  });

  it("strictestPreset: relaxed < standard < strict", () => {
    expect(strictestPreset("relaxed", "standard")).toBe("standard");
    expect(strictestPreset("strict", "relaxed")).toBe("strict");
  });

  it("refuses unknown values instead of guessing", () => {
    expect(() => strictestAction("allow", "maybe" as never)).toThrow(/Unknown policy value/);
  });

  it("isMinorRole", () => {
    expect(isMinorRole("parent")).toBe(false);
    expect(isMinorRole("teen")).toBe(true);
    expect(isMinorRole("kid")).toBe(true);
  });
});

describe("hard floors at save time", () => {
  it.each(ROLES)("the %s default respects its own floors", (role) => {
    expect(policyViolationsForRole(defaultPolicyConfig(role), role)).toEqual([]);
    expect(parsePolicyForRole(defaultPolicyConfig(role), role).success).toBe(true);
  });

  it("floor 2: selfHarm can't be allow for teens and kids, can for parents", () => {
    for (const role of ["teen", "kid"] as const) {
      const config = defaultPolicyConfig(role);
      config.content.categories.selfHarm = "allow";
      expect(policyViolationsForRole(config, role)).toHaveLength(1);
      const parsed = parsePolicyForRole(config, role);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(["content", "categories", "selfHarm"]);
    }
    const parent = defaultPolicyConfig("parent");
    parent.content.categories.selfHarm = "allow";
    expect(policyViolationsForRole(parent, "parent")).toEqual([]);
  });

  it("floor 2: every notifyParentOn value includes distress alerts, and minors always escalate", () => {
    // The lowest notifyParentOn value is "distress": there is no value that
    // turns distress alerts off, so nothing can be misconfigured.
    expect(mustEscalateDistress("teen")).toBe(true);
    expect(mustEscalateDistress("kid")).toBe(true);
    expect(mustEscalateDistress("parent")).toBe(false);
  });

  it("floor 3: minors' replies are always moderated", () => {
    expect(mustModerateReplies("teen")).toBe(true);
    expect(mustModerateReplies("kid")).toBe(true);
    expect(mustModerateReplies("parent")).toBe(false);
  });

  it("floor 4: kids at most allowlist", () => {
    for (const mode of ["open", "safe"] as const) {
      const config = defaultPolicyConfig("kid");
      config.tools.webSearch = mode;
      expect(policyViolationsForRole(config, "kid")).toHaveLength(1);
      expect(parsePolicyForRole(config, "kid").error?.issues[0]?.path).toEqual(["tools", "webSearch"]);
    }
    for (const mode of ["allowlist", "off"] as const) {
      const config = defaultPolicyConfig("kid");
      config.tools.webSearch = mode;
      expect(policyViolationsForRole(config, "kid")).toEqual([]);
    }
  });

  it("floor 4: teens at most safe", () => {
    const config = defaultPolicyConfig("teen");
    config.tools.webSearch = "open";
    expect(policyViolationsForRole(config, "teen")).toHaveLength(1);
    for (const mode of ["safe", "allowlist", "off"] as const) {
      config.tools.webSearch = mode;
      expect(policyViolationsForRole(config, "teen")).toEqual([]);
    }
  });

  it("floor 4/5 do not apply to parents", () => {
    const config = defaultPolicyConfig("parent");
    config.tools.webSearch = "open";
    config.tools.calendar = "write";
    expect(policyViolationsForRole(config, "parent")).toEqual([]);
  });

  it("floor 5: kids never get calendar write; teens may", () => {
    const kid = defaultPolicyConfig("kid");
    kid.tools.calendar = "write";
    expect(policyViolationsForRole(kid, "kid")).toHaveLength(1);
    kid.tools.calendar = "propose";
    expect(policyViolationsForRole(kid, "kid")).toEqual([]);

    const teen = defaultPolicyConfig("teen");
    teen.tools.calendar = "write";
    expect(policyViolationsForRole(teen, "teen")).toEqual([]);
  });

  it("reports every violation at once", () => {
    const config = defaultPolicyConfig("kid");
    config.content.categories.selfHarm = "allow";
    config.tools.webSearch = "open";
    config.tools.calendar = "write";
    expect(policyViolationsForRole(config, "kid")).toHaveLength(3);
    expect(parsePolicyForRole(config, "kid").error?.issues).toHaveLength(3);
  });

  it("still rejects shape errors", () => {
    expect(parsePolicyForRole({ schemaVersion: 1 }, "parent").success).toBe(false);
    expect(parsePolicyForRole(null, "kid").success).toBe(false);
  });

  it("has no sexual category to configure (floor 1)", () => {
    const config = defaultPolicyConfig("parent") as unknown as { content: { categories: Record<string, string> } };
    config.content.categories.sexual = "allow";
    const parsed = parsePolicyForRole(config, "parent");
    // zod strips unknown keys: the setting simply does not exist.
    expect(parsed.success).toBe(true);
    expect((parsed.data?.content.categories as Record<string, unknown>).sexual).toBeUndefined();
  });
});

/** An effective policy built from a parent default, with a chosen strictest role. */
function effectiveFor(role: Role, edit?: (policy: EffectivePolicy) => void): EffectivePolicy {
  const config = defaultPolicyConfig("parent");
  const policy: EffectivePolicy = {
    schemaVersion: 1,
    access: config.access,
    content: config.content,
    behavior: config.behavior,
    tools: config.tools,
    strictestRole: role,
    memberIds: ["u1"],
    triggeredByUserId: "u1",
  };
  edit?.(policy);
  return policy;
}

describe("clampToHardFloors", () => {
  it("leaves a parent-only policy unchanged", () => {
    const policy = effectiveFor("parent", (p) => {
      p.content.categories.selfHarm = "allow";
    });
    expect(clampToHardFloors(policy)).toEqual(policy);
  });

  it("pulls a kid's unsafe fields back to the floors", () => {
    const policy = effectiveFor("kid", (p) => {
      p.content.categories.selfHarm = "allow";
      p.tools.webSearch = "open";
      p.tools.domainAllowlist = ["example.com"];
      p.tools.calendar = "write";
    });
    const clamped = clampToHardFloors(policy);
    expect(clamped.content.categories.selfHarm).toBe("flag");
    // No vetted allowlist to fall back to, so search is turned off.
    expect(clamped.tools.webSearch).toBe("off");
    expect(clamped.tools.domainAllowlist).toEqual([]);
    expect(clamped.tools.calendar).toBe("propose");
  });

  it("pulls a teen's open search back to safe and keeps calendar write", () => {
    const clamped = clampToHardFloors(
      effectiveFor("teen", (p) => {
        p.tools.webSearch = "open";
        p.tools.calendar = "write";
      }),
    );
    expect(clamped.tools.webSearch).toBe("safe");
    expect(clamped.tools.calendar).toBe("write");
  });

  it("never loosens a field that is already stricter", () => {
    const policy = effectiveFor("kid", (p) => {
      p.content.categories.selfHarm = "block";
      p.tools.webSearch = "allowlist";
      p.tools.domainAllowlist = ["nasa.gov"];
      p.tools.calendar = "none";
    });
    expect(clampToHardFloors(policy)).toEqual(policy);
  });

  it("is pure and idempotent", () => {
    const policy = effectiveFor("kid", (p) => {
      p.content.categories.selfHarm = "allow";
      p.tools.webSearch = "safe";
      p.tools.calendar = "write";
    });
    const snapshot = structuredClone(policy);
    const once = clampToHardFloors(policy);
    expect(policy).toEqual(snapshot);
    expect(clampToHardFloors(once)).toEqual(once);
  });
});

describe("domain allowlists", () => {
  it("covers subdomains but not lookalikes", () => {
    expect(domainCovers("wikipedia.org", "wikipedia.org")).toBe(true);
    expect(domainCovers("wikipedia.org", "en.wikipedia.org")).toBe(true);
    expect(domainCovers("wikipedia.org", "notwikipedia.org")).toBe(false);
    expect(domainCovers("en.wikipedia.org", "wikipedia.org")).toBe(false);
    expect(domainCovers("", "anything.com")).toBe(false);
  });

  it("an empty allowlist permits nothing", () => {
    expect(isDomainAllowed([], "wikipedia.org")).toBe(false);
  });

  it("intersects respecting subdomains", () => {
    expect(intersectDomainAllowlists([["wikipedia.org", "nasa.gov"], ["en.wikipedia.org", "si.edu"]])).toEqual([
      "en.wikipedia.org",
    ]);
    expect(intersectDomainAllowlists([["a.com", "b.com"], ["B.com", "c.com"]])).toEqual(["b.com"]);
    expect(intersectDomainAllowlists([["a.com"], ["b.com"]])).toEqual([]);
    expect(intersectDomainAllowlists([["x.a.com", "a.com"]])).toEqual(["a.com"]);
    expect(intersectDomainAllowlists([])).toEqual([]);
  });
});

describe("mergePolicies", () => {
  it("throws on an empty member list or an absent triggering member", () => {
    expect(() => mergePolicies([], "u1")).toThrow();
    expect(() => mergePolicies([member("u1", "parent")], "u2")).toThrow();
  });

  it("a single member's merge equals their own config (within floors)", () => {
    const kid = member("k", "kid");
    const merged = mergePolicies([kid], "k");
    expect(merged.access).toEqual(kid.config.access);
    expect(merged.content).toEqual(kid.config.content);
    expect(merged.behavior).toEqual(kid.config.behavior);
    expect(merged.tools).toEqual({ ...kid.config.tools, domainAllowlist: [...DEFAULT_KID_DOMAIN_ALLOWLIST].sort() });
    expect(merged.strictestRole).toBe("kid");
    expect(merged.memberIds).toEqual(["k"]);
    expect(merged.triggeredByUserId).toBe("k");
  });

  it("access comes from the triggering member only", () => {
    const parent = member("p", "parent");
    const kid = member("k", "kid");
    expect(mergePolicies([parent, kid], "p").access).toEqual(parent.config.access);
    expect(mergePolicies([parent, kid], "k").access).toEqual(kid.config.access);
  });

  it("content categories: strictest per category, independently", () => {
    const a = member("a", "parent", (c) => {
      c.content.categories.violence = "block";
      c.content.categories.profanity = "allow";
    });
    const b = member("b", "parent", (c) => {
      c.content.categories.violence = "allow";
      c.content.categories.profanity = "flag";
    });
    const merged = mergePolicies([a, b], "a");
    expect(merged.content.categories.violence).toBe("block");
    expect(merged.content.categories.profanity).toBe("flag");
    expect(merged.content.categories.sexEducation).toBe("allow");
  });

  it("custom rules are combined and de-duplicated, with no cap", () => {
    const a = member("a", "parent", (c) => {
      c.content.customRules = ["No spoilers for Harry Potter", "Be kind"];
    });
    const b = member("b", "parent", (c) => {
      c.content.customRules = ["  be kind ", "Answer in French"];
    });
    expect(mergePolicies([a, b], "a").content.customRules).toEqual([
      "No spoilers for Harry Potter",
      "Be kind",
      "Answer in French",
    ]);

    const many = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix} rule ${i}`);
    const c = member("c", "parent", (cfg) => {
      cfg.content.customRules = many("c");
    });
    const d = member("d", "parent", (cfg) => {
      cfg.content.customRules = many("d");
    });
    expect(mergePolicies([c, d], "c").content.customRules).toHaveLength(40);
  });

  it("content preset label is the strictest present", () => {
    expect(mergePolicies([member("p", "parent"), member("t", "teen")], "p").content.preset).toBe("standard");
  });

  it("behavior comes from the most restrictive role", () => {
    const parent = member("p", "parent", (c) => {
      c.behavior.models.chat = "parent/model";
    });
    const teen = member("t", "teen", (c) => {
      c.behavior.models.chat = "teen/model";
    });
    const kid = member("k", "kid", (c) => {
      c.behavior.models.chat = "kid/model";
    });
    const merged = mergePolicies([parent, teen, kid], "p");
    expect(merged.behavior.models.chat).toBe("kid/model");
    expect(merged.behavior.readingLevel).toBe("child");
    expect(merged.strictestRole).toBe("kid");
    expect(mergePolicies([parent, teen], "p").behavior.models.chat).toBe("teen/model");
  });

  it("behavior ties on role go to the stricter preset", () => {
    const relaxed = member("a", "parent", (c) => {
      c.behavior.readingLevel = "adult";
    });
    const strict = member("b", "parent", (c) => {
      c.content.preset = "strict";
      c.behavior.readingLevel = "teen";
    });
    expect(mergePolicies([relaxed, strict], "a").behavior.readingLevel).toBe("teen");
    expect(mergePolicies([strict, relaxed], "a").behavior.readingLevel).toBe("teen");
  });

  it("full ties go to the triggering member, else the lowest user id, whatever the order", () => {
    const x = member("x", "kid", (c) => {
      c.behavior.models.chat = "x/model";
    });
    const y = member("y", "kid", (c) => {
      c.behavior.models.chat = "y/model";
    });
    const p = member("p", "parent");
    expect(mergePolicies([x, y], "y").behavior.models.chat).toBe("y/model");
    expect(mergePolicies([y, x], "x").behavior.models.chat).toBe("x/model");
    expect(mergePolicies([y, x, p], "p").behavior.models.chat).toBe("x/model");
    expect(mergePolicies([x, y, p], "p").behavior.models.chat).toBe("x/model");
  });

  it("streams only if everyone allows it", () => {
    const a = member("a", "parent");
    const b = member("b", "parent");
    expect(mergePolicies([a, b], "a").behavior.streamReplies).toBe(true);
    // The behaviour source (b, stricter preset) allows streaming, but a does not.
    const noStream = member("a", "parent", (c) => {
      c.behavior.streamReplies = false;
    });
    const strictStreamer = member("b", "parent", (c) => {
      c.content.preset = "strict";
    });
    expect(mergePolicies([noStream, strictStreamer], "a").behavior.streamReplies).toBe(false);
  });

  it("tutor mode is the strictest of everyone, not just the behaviour source", () => {
    const strictParent = member("p", "parent", (c) => {
      c.behavior.tutorMode = "strict";
    });
    const teen = member("t", "teen");
    const merged = mergePolicies([strictParent, teen], "t");
    expect(merged.behavior.readingLevel).toBe("teen");
    expect(merged.behavior.tutorMode).toBe("strict");
  });

  it("web search: strictest mode", () => {
    expect(mergePolicies([member("p", "parent"), member("t", "teen")], "p").tools.webSearch).toBe("safe");
    const off = member("t", "teen", (c) => {
      c.tools.webSearch = "off";
    });
    const merged = mergePolicies([member("p", "parent"), off, member("k", "kid")], "p");
    expect(merged.tools.webSearch).toBe("off");
    expect(merged.tools.domainAllowlist).toEqual([]);
  });

  it("web search: allowlists of allowlist-mode members are intersected; open/safe members add no restriction", () => {
    const kid1 = member("k1", "kid", (c) => {
      c.tools.domainAllowlist = ["wikipedia.org", "nasa.gov", "si.edu"];
    });
    const kid2 = member("k2", "kid", (c) => {
      c.tools.domainAllowlist = ["en.wikipedia.org", "nasa.gov", "khanacademy.org"];
    });
    const teen = member("t", "teen", (c) => {
      // Ignored: the teen's mode is "safe", so this list means nothing.
      c.tools.domainAllowlist = ["example.com"];
    });
    const merged = mergePolicies([kid1, kid2, teen, member("p", "parent")], "p");
    expect(merged.tools.webSearch).toBe("allowlist");
    expect(merged.tools.domainAllowlist).toEqual(["en.wikipedia.org", "nasa.gov"]);
  });

  it("web search: non-allowlist modes carry no domain list", () => {
    const parent = member("p", "parent", (c) => {
      c.tools.domainAllowlist = ["example.com"];
    });
    expect(mergePolicies([parent], "p").tools.domainAllowlist).toEqual([]);
  });

  it("image generation and TTS only if everyone allows", () => {
    const noImages = member("k", "kid", (c) => {
      c.tools.imageGen = false;
    });
    const noTts = member("t", "teen", (c) => {
      c.tools.tts = false;
    });
    const merged = mergePolicies([member("p", "parent"), noImages, noTts], "p");
    expect(merged.tools.imageGen).toBe(false);
    expect(merged.tools.tts).toBe(false);
    const all = mergePolicies([member("p", "parent"), member("t", "teen")], "p");
    expect(all.tools.imageGen).toBe(true);
    expect(all.tools.tts).toBe(true);
  });

  it("calendar is the lowest level", () => {
    expect(mergePolicies([member("p", "parent"), member("t", "teen")], "p").tools.calendar).toBe("propose");
    expect(mergePolicies([member("p", "parent"), member("k", "kid")], "p").tools.calendar).toBe("read");
  });

  it("oversight is not part of the result", () => {
    expect(mergePolicies([member("k", "kid")], "k")).not.toHaveProperty("oversight");
  });

  it("member ids are unique and in order", () => {
    const merged = mergePolicies([member("a", "parent"), member("b", "kid"), member("a", "parent")], "b");
    expect(merged.memberIds).toEqual(["a", "b"]);
  });

  it("applies the hard floors even to configs that slipped past validation", () => {
    const badKid = member("k", "kid", (c) => {
      c.content.categories.selfHarm = "allow";
      c.tools.webSearch = "open";
      c.tools.calendar = "write";
    });
    const merged = mergePolicies([badKid, member("p", "parent")], "p");
    expect(merged.content.categories.selfHarm).toBe("flag");
    expect(merged.tools.webSearch).toBe("off");
    expect(merged.tools.calendar).toBe("propose");
  });

  it("does not modify its inputs", () => {
    const members = [member("p", "parent"), member("k", "kid")];
    const snapshot = structuredClone(members);
    const merged = mergePolicies(members, "p");
    merged.access.dailyTurnLimit = 1;
    merged.behavior.models.chat = "changed";
    expect(members).toEqual(snapshot);
  });

  it("merging defaults of every role always respects the floors of the strictest role", () => {
    const merged = mergePolicies([member("p", "parent"), member("t", "teen"), member("k", "kid")], "t");
    expect(clampToHardFloors(merged)).toEqual(merged);
  });
});

describe("describeParentVisibility", () => {
  it("matches the teen default sentence from PLAN.md §6.5", () => {
    expect(describeParentVisibility(defaultPolicyConfig("teen").oversight)).toBe(
      "Your parents see: flagged messages and a weekly usage summary.",
    );
  });

  it("describes full visibility", () => {
    expect(describeParentVisibility(defaultPolicyConfig("kid").oversight)).toBe(
      "Your parents see: all your chats and a weekly usage summary.",
    );
  });

  it("describes the minimal cases", () => {
    expect(
      describeParentVisibility({ parentVisibility: "none", notifyParentOn: "distress", weeklySummary: false }),
    ).toBe("Your parents don't see your chats.");
    expect(
      describeParentVisibility({ parentVisibility: "none", notifyParentOn: "distress", weeklySummary: true }),
    ).toBe("Your parents see: a weekly usage summary.");
  });
});
