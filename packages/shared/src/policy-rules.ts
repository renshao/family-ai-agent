/**
 * Policy rules (PLAN.md §6.2–6.5): the orderings that "strictest wins" relies
 * on, the hard floors (§6.4) as code, and the merge of every present member's
 * policy into the `EffectivePolicy` one agent turn runs under.
 *
 * Everything here is pure (no I/O), so the server, the web app's settings page
 * and the tests all apply exactly the same rules.
 *
 * Safety-critical: this file decides how permissive the agent may be when
 * several people (possibly including children) read the same reply. Every
 * merge rule and every floor below says why it is the way it is.
 */
import { z } from "zod";
import { MINOR_ROLES, MODERATION_ACTIONS, type Role } from "./enums.ts";
import {
  CALENDAR_LEVELS,
  CONTENT_CATEGORIES,
  POLICY_SCHEMA_VERSION,
  PolicyConfig,
  TUTOR_MODES,
  WEB_SEARCH_MODES,
  type CalendarLevel,
  type ContentConfig,
  type ContentPreset,
  type EffectivePolicy,
  type OversightConfig,
  type PolicyAction,
  type TutorMode,
  type WebSearchMode,
} from "./policy.ts";

/**
 * Deep copy of plain JSON data such as a policy config. Used instead of
 * `structuredClone`, which is not in this package's type library (the shared
 * package targets plain ES2024, not Node or the DOM). Policies are always
 * JSON (they live in a `jsonb` column), so nothing is lost.
 *
 * @param value JSON-compatible data (no functions, dates, `undefined` values or cycles).
 * @returns An independent copy.
 */
export function copyPolicyData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Orderings
// ---------------------------------------------------------------------------

/**
 * Roles ordered least to most restrictive (parent < teen < kid). Used to find
 * the most restrictive member present, whose behaviour settings apply and
 * whose hard floors bind the whole turn.
 */
export const ROLES_BY_RESTRICTIVENESS = ["parent", "teen", "kid"] as const satisfies readonly Role[];

/**
 * Content presets ordered least to most strict. Note `CONTENT_PRESETS` in
 * `policy.ts` is listed strict-first for the UI, so it can't be used as an order.
 */
export const PRESETS_BY_STRICTNESS = ["relaxed", "standard", "strict"] as const satisfies readonly ContentPreset[];

/**
 * Position of `value` in `order`.
 *
 * @throws Error if `value` is not in `order` (a value outside the enum is a bug
 *   or corrupted data; refusing is safer than guessing its strictness).
 */
function rankIn<T extends string>(order: readonly T[], value: T): number {
  const index = order.indexOf(value);
  if (index === -1) throw new Error(`Unknown policy value "${value}".`);
  return index;
}

/** The value of `values` that comes latest in `order`. */
function latestIn<T extends string>(order: readonly T[], first: T, rest: readonly T[]): T {
  let latest = first;
  for (const value of rest) {
    if (rankIn(order, value) > rankIn(order, latest)) latest = value;
  }
  return latest;
}

/** The value of `values` that comes earliest in `order`. */
function earliestIn<T extends string>(order: readonly T[], first: T, rest: readonly T[]): T {
  let earliest = first;
  for (const value of rest) {
    if (rankIn(order, value) < rankIn(order, earliest)) earliest = value;
  }
  return earliest;
}

/**
 * Strictest moderation action (allow < flag < block).
 *
 * @param first At least one action is required, so there is always an answer.
 * @param rest Further actions to compare.
 * @returns The most restrictive of the given actions.
 */
export function strictestAction(first: PolicyAction, ...rest: PolicyAction[]): PolicyAction {
  return latestIn(MODERATION_ACTIONS, first, rest);
}

/**
 * Strictest web search mode (open < safe < allowlist < off).
 *
 * @returns The most restrictive of the given modes.
 */
export function strictestWebSearchMode(first: WebSearchMode, ...rest: WebSearchMode[]): WebSearchMode {
  return latestIn(WEB_SEARCH_MODES, first, rest);
}

/**
 * Lowest calendar access level (none < read < propose < write).
 *
 * @returns The least permissive of the given levels.
 */
export function lowestCalendarLevel(first: CalendarLevel, ...rest: CalendarLevel[]): CalendarLevel {
  return earliestIn(CALENDAR_LEVELS, first, rest);
}

/**
 * Strictest tutor mode (off < guide < strict).
 *
 * @returns The most restrictive of the given modes.
 */
export function strictestTutorMode(first: TutorMode, ...rest: TutorMode[]): TutorMode {
  return latestIn(TUTOR_MODES, first, rest);
}

/**
 * Most restrictive role (parent < teen < kid).
 *
 * @returns The role whose protections are strongest.
 */
export function mostRestrictiveRole(first: Role, ...rest: Role[]): Role {
  return latestIn(ROLES_BY_RESTRICTIVENESS, first, rest);
}

/**
 * Strictest content preset (relaxed < standard < strict). Presets are a UI
 * label only; this is used to break ties between members of the same role.
 *
 * @returns The strictest of the given presets.
 */
export function strictestPreset(first: ContentPreset, ...rest: ContentPreset[]): ContentPreset {
  return latestIn(PRESETS_BY_STRICTNESS, first, rest);
}

/** Whether `role` is a minor (teen or kid). Hard floors 2–5 apply only to minors. */
export function isMinorRole(role: Role): boolean {
  return (MINOR_ROLES as readonly Role[]).includes(role);
}

// ---------------------------------------------------------------------------
// Hard floors (PLAN.md §6.4)
//
// A hard floor is a guarantee no stored policy can loosen. Each one is
// enforced twice: here when a policy is saved (the schema rejects it), and
// again at runtime by `clampToHardFloors`, because stored data can be old,
// hand-edited or corrupted, and a child's safety must not depend on it.
//
// 1. Explicit or sexualized content is always blocked, for every role.
//    Enforced by having NO `sexual` category in `PolicyConfig` (nothing to
//    configure) and by the moderation pipeline, which always blocks it at
//    every stage. Nothing in this file can turn it off because there is no
//    field for it.
// 2. Distress is always escalated for teens and kids, and their `selfHarm`
//    can't be `allow`. The `selfHarm` part is checked below. Escalation is
//    guaranteed by `mustEscalateDistress` plus the shape of `notifyParentOn`:
//    its lowest value is `distress`, so every possible setting alerts parents
//    on distress; there is no "never" value to pick.
// 3. Teen and kid replies are always moderated, and blocked if moderation
//    fails. There is no setting for it; `mustModerateReplies` states it for
//    the agent loop. Note `behavior.streamReplies` does not weaken this: the
//    agent loop must moderate a minor's reply before it is displayed whatever
//    `streamReplies` says (streaming is also merged "only if everyone allows",
//    and the minor defaults turn it off).
// 4. Web search is at most `allowlist` for kids and at most `safe` for teens.
// 5. Kids never get calendar `write`.
// ---------------------------------------------------------------------------

/**
 * Most permissive web search mode each role may have (hard floor 4).
 * Kids: only vetted sites. Teens: filtered search, never unfiltered.
 */
export const MAX_WEB_SEARCH_BY_ROLE: Readonly<Record<Role, WebSearchMode>> = {
  parent: "open",
  teen: "safe",
  kid: "allowlist",
};

/**
 * Most permissive calendar level each role may have (hard floor 5). A kid can
 * at most propose events, which a parent then approves.
 */
export const MAX_CALENDAR_BY_ROLE: Readonly<Record<Role, CalendarLevel>> = {
  parent: "write",
  teen: "write",
  kid: "propose",
};

/**
 * Least strict `selfHarm` action each role may have (hard floor 2). For minors
 * self-harm content is at least flagged, so it is always seen and escalated.
 */
export const MIN_SELF_HARM_ACTION_BY_ROLE: Readonly<Record<Role, PolicyAction>> = {
  parent: "allow",
  teen: "flag",
  kid: "flag",
};

/**
 * Hard floor 2: whether distress signals from this role must be escalated (a
 * supportive reply plus a parent alert) whatever the oversight settings say.
 * The moderation pipeline calls this; there is no setting that can change it.
 */
export function mustEscalateDistress(role: Role): boolean {
  return isMinorRole(role);
}

/**
 * Hard floor 3: whether replies read by this role must pass output moderation
 * before anyone sees them (and be blocked if moderation fails). Applies to
 * the turn's `strictestRole`, so a parent's reply in a group with a kid is
 * moderated too. Independent of `behavior.streamReplies`.
 */
export function mustModerateReplies(role: Role): boolean {
  return isMinorRole(role);
}

/** One way a config breaks a hard floor, located like a zod issue. */
export type FloorViolation = {
  /** Path of the offending field inside `PolicyConfig`, e.g. `["tools", "webSearch"]`. */
  path: string[];
  /** Plain-language explanation, safe to show to a parent. */
  message: string;
};

/**
 * Checks a config against the hard floors for `role`. The single source of
 * the save-time floor checks; both {@link policyViolationsForRole} and the
 * zod schema from {@link policyConfigSchemaForRole} use it.
 */
function floorViolations(config: PolicyConfig, role: Role): FloorViolation[] {
  const violations: FloorViolation[] = [];

  // Floor 2: self-harm content must at least be flagged for minors, so it can
  // be escalated. `allow` would let it pass silently.
  const minSelfHarm = MIN_SELF_HARM_ACTION_BY_ROLE[role];
  if (strictestAction(config.content.categories.selfHarm, minSelfHarm) !== config.content.categories.selfHarm) {
    violations.push({
      path: ["content", "categories", "selfHarm"],
      message: `Self-harm can't be set to "${config.content.categories.selfHarm}" for a ${role}; it must be at least "${minSelfHarm}".`,
    });
  }

  // Floor 4: web search no more open than the role's maximum.
  const maxSearch = MAX_WEB_SEARCH_BY_ROLE[role];
  if (strictestWebSearchMode(config.tools.webSearch, maxSearch) !== config.tools.webSearch) {
    violations.push({
      path: ["tools", "webSearch"],
      message: `Web search can't be "${config.tools.webSearch}" for a ${role}; the most open allowed is "${maxSearch}".`,
    });
  }

  // Floor 5: calendar access no higher than the role's maximum (kids: never write).
  const maxCalendar = MAX_CALENDAR_BY_ROLE[role];
  if (lowestCalendarLevel(config.tools.calendar, maxCalendar) !== config.tools.calendar) {
    violations.push({
      path: ["tools", "calendar"],
      message: `Calendar access can't be "${config.tools.calendar}" for a ${role}; the most allowed is "${maxCalendar}".`,
    });
  }

  return violations;
}

/**
 * Lists the hard floors a config breaks for a member with `role`.
 *
 * @param config An already shape-valid policy config.
 * @param role Role of the member the config belongs to.
 * @returns Human-readable problems; empty when the config respects every floor.
 */
export function policyViolationsForRole(config: PolicyConfig, role: Role): string[] {
  return floorViolations(config, role).map((violation) => violation.message);
}

/**
 * Builds the zod schema for a member's stored policy: `PolicyConfig` plus the
 * hard floors for `role`. "The zod schema rejects teen and kid policies that
 * violate these" (PLAN.md §6.4). Use it on every write and read.
 *
 * @param role Role of the member the config belongs to.
 * @returns A schema whose issues for floor violations point at the offending field.
 */
export function policyConfigSchemaForRole(role: Role) {
  return PolicyConfig.superRefine((config, ctx) => {
    for (const violation of floorViolations(config, role)) {
      ctx.addIssue({ code: "custom", path: violation.path, message: violation.message });
    }
  });
}

/**
 * Validates untrusted input as a policy for a member with `role` (shape and
 * hard floors). Never throws.
 *
 * @returns zod's safe-parse result: `data` on success, `error.issues` otherwise.
 */
export function parsePolicyForRole(input: unknown, role: Role): z.ZodSafeParseResult<PolicyConfig> {
  return policyConfigSchemaForRole(role).safeParse(input);
}

/**
 * Re-applies the hard floors to an effective policy at runtime, against its
 * `strictestRole`, whatever the stored policies said. The agent loop calls
 * this (and `mergePolicies` calls it last), so a bad row in the database or a
 * bug in a merge rule can never give a child more than the floors allow.
 *
 * Only tightens, never loosens: a field already stricter than its floor is
 * left alone. Pure and idempotent: returns a new object, and clamping twice
 * gives the same result as clamping once.
 *
 * @param effective The merged policy to check.
 * @returns A copy with every floor-breaking field pulled back to its floor.
 */
export function clampToHardFloors(effective: EffectivePolicy): EffectivePolicy {
  const clamped = copyPolicyData(effective);
  const role = clamped.strictestRole;

  // Floor 2: a minor is present, so self-harm content is at least flagged.
  clamped.content.categories.selfHarm = strictestAction(
    clamped.content.categories.selfHarm,
    MIN_SELF_HARM_ACTION_BY_ROLE[role],
  );

  // Floor 4: web search no more open than the role allows. If a kid's search
  // had to be pulled back from `open`/`safe`, there is no vetted allowlist to
  // fall back to (the list on hand was never meant as one), so search is
  // turned off rather than guessing which sites are safe.
  const allowedSearch = strictestWebSearchMode(clamped.tools.webSearch, MAX_WEB_SEARCH_BY_ROLE[role]);
  if (allowedSearch !== clamped.tools.webSearch) {
    clamped.tools.webSearch = allowedSearch === "allowlist" ? "off" : allowedSearch;
    // The new mode is never `allowlist`, so a domain list has no meaning.
    clamped.tools.domainAllowlist = [];
  }

  // Floor 5: calendar access no higher than the role allows (kids never write).
  clamped.tools.calendar = lowestCalendarLevel(clamped.tools.calendar, MAX_CALENDAR_BY_ROLE[role]);

  // Floors 1 and 3 have no field to clamp: sexual content has no category,
  // and reply moderation for minors is unconditional in the agent loop.
  return clamped;
}

// ---------------------------------------------------------------------------
// Domain allowlists
// ---------------------------------------------------------------------------

/** Normalizes a domain for comparison: lowercase, no surrounding dots or spaces. */
function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

/**
 * Whether an allowlist entry covers a domain. Entries include their
 * subdomains: "wikipedia.org" covers "en.wikipedia.org" but not "notwikipedia.org".
 */
export function domainCovers(entry: string, domain: string): boolean {
  const normalizedEntry = normalizeDomain(entry);
  const normalizedDomain = normalizeDomain(domain);
  if (normalizedEntry === "") return false;
  return normalizedDomain === normalizedEntry || normalizedDomain.endsWith(`.${normalizedEntry}`);
}

/**
 * Whether `hostname` may be searched under `allowlist`. An empty allowlist
 * permits nothing.
 */
export function isDomainAllowed(allowlist: readonly string[], hostname: string): boolean {
  return allowlist.some((entry) => domainCovers(entry, hostname));
}

/**
 * Intersects several domain allowlists, respecting subdomains: the result
 * permits a site only if every list permits it. E.g. ["wikipedia.org"] and
 * ["en.wikipedia.org", "nasa.gov"] give ["en.wikipedia.org"].
 *
 * Works because a domain's set (itself plus subdomains) intersected with
 * another's is either the narrower of the two (one covers the other) or
 * empty, so every answer is some entry from the input lists.
 *
 * @param lists At least one list. A single list is returned normalized.
 * @returns A sorted, de-duplicated list with no entry covered by another.
 */
export function intersectDomainAllowlists(lists: readonly (readonly string[])[]): string[] {
  if (lists.length === 0) return [];
  const candidates = new Set(lists.flat().map(normalizeDomain).filter((domain) => domain !== ""));
  const common = [...candidates].filter((domain) => lists.every((list) => isDomainAllowed(list, domain)));
  // Drop entries already covered by a broader entry in the result.
  const minimal = common.filter(
    (domain) => !common.some((other) => other !== domain && domainCovers(other, domain)),
  );
  return minimal.sort();
}

// ---------------------------------------------------------------------------
// Merge (PLAN.md §6.2)
// ---------------------------------------------------------------------------

/** One human present in the conversation, with their own validated policy. */
export type PolicyMember = {
  /** The member's user id. */
  userId: string;
  /** The member's family role; decides which hard floors apply. */
  role: Role;
  /** The member's own policy, already validated against their role's floors. */
  config: PolicyConfig;
};

/**
 * Picks the member whose `behavior` settings apply: the most restrictive role
 * (kid > teen > parent); ties go to the stricter content preset. Remaining
 * ties go to the triggering member if they are among them, otherwise to the
 * lowest user id, so the result never depends on the order rows came back in.
 */
function mostRestrictiveMember(members: readonly PolicyMember[], triggeringUserId: string): PolicyMember {
  const score = (member: PolicyMember) => [
    rankIn(ROLES_BY_RESTRICTIVENESS, member.role),
    rankIn(PRESETS_BY_STRICTNESS, member.config.content.preset),
  ];
  const sorted = [...members].sort((a, b) => {
    const [roleA = 0, presetA = 0] = score(a);
    const [roleB = 0, presetB = 0] = score(b);
    if (roleA !== roleB) return roleB - roleA;
    if (presetA !== presetB) return presetB - presetA;
    if (a.userId === triggeringUserId) return -1;
    if (b.userId === triggeringUserId) return 1;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });
  const winner = sorted[0];
  if (!winner) throw new Error("No members to choose from.");
  return winner;
}

/**
 * Merges content rules: the strictest action per category (everyone reads the
 * reply, so the most protective setting of anyone present wins), all custom
 * rules combined, and the strictest preset as the label.
 */
function mergeContent(members: readonly PolicyMember[]): EffectivePolicy["content"] {
  const [first, ...rest] = members.map((member) => member.config.content);
  if (!first) throw new Error("No members to merge.");

  const categories = { ...first.categories };
  for (const category of CONTENT_CATEGORIES) {
    categories[category] = strictestAction(
      first.categories[category],
      ...rest.map((content) => content.categories[category]),
    );
  }

  return {
    // Label only, never enforced; the strictest keeps the UI honest.
    preset: strictestPreset(first.preset, ...rest.map((content) => content.preset)),
    categories,
    customRules: combineCustomRules([first, ...rest]),
  };
}

/**
 * Combines every member's custom rules, keeping the first copy of rules that
 * differ only in case or surrounding spaces. No cap: every rule applies.
 */
function combineCustomRules(contents: readonly ContentConfig[]): string[] {
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const rule of contents.flatMap((content) => content.customRules)) {
    const trimmed = rule.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === "" || seen.has(key)) continue;
    seen.add(key);
    combined.push(trimmed);
  }
  return combined;
}

/**
 * Merges tool permissions. Each tool is as restricted as the strictest member
 * present needs it to be.
 *
 * Web search allowlists: if the merged mode is `allowlist`, the domains are
 * the intersection of the allowlists of the members whose own mode is
 * `allowlist`. Members on `open` or `safe` add no domain restriction: their
 * own settings would already permit any site, and the allowlist members'
 * vetted lists are stricter than their filtered search. (If anyone is `off`,
 * the merged mode is `off` and no list matters.) For any mode other than
 * `allowlist` the list is emptied, since it has no meaning there.
 */
function mergeTools(members: readonly PolicyMember[]): EffectivePolicy["tools"] {
  const [first, ...rest] = members.map((member) => member.config.tools);
  if (!first) throw new Error("No members to merge.");
  const all = [first, ...rest];

  const webSearch = strictestWebSearchMode(first.webSearch, ...rest.map((tools) => tools.webSearch));
  const domainAllowlist =
    webSearch === "allowlist"
      ? intersectDomainAllowlists(
          all.filter((tools) => tools.webSearch === "allowlist").map((tools) => tools.domainAllowlist),
        )
      : [];

  return {
    webSearch,
    domainAllowlist,
    // Only if everyone allows it.
    imageGen: all.every((tools) => tools.imageGen),
    calendar: lowestCalendarLevel(first.calendar, ...rest.map((tools) => tools.calendar)),
    // Only if everyone allows it.
    tts: all.every((tools) => tools.tts),
  };
}

/**
 * Merges the policies of everyone present into the policy one agent turn runs
 * under (PLAN.md §6.2):
 *
 * - `access`: not merged; the triggering member's own (their quiet hours and
 *   limits, since they are the one asking).
 * - `content.categories`: strictest action per category.
 * - `content.customRules`: combined; every member's rules apply.
 * - `behavior`: the most restrictive member's (kid > teen > parent; ties go to
 *   the stricter preset), except `streamReplies` (only if everyone allows it)
 *   and `tutorMode` (strictest of everyone).
 * - `tools`: strictest web search (allowlists intersected, see `mergeTools`);
 *   image generation and TTS only if everyone allows; lowest calendar level.
 * - `oversight`: not merged and not part of the result; it is about each person.
 *
 * The result is finally passed through {@link clampToHardFloors} for the most
 * restrictive role present, so the floors hold even if a stored config slipped
 * past validation.
 *
 * @param members Every human currently in the conversation, with their own policy.
 * @param triggeringUserId The member whose message triggered the turn.
 * @returns A new effective policy; the inputs are not modified.
 * @throws Error if `members` is empty or the triggering member is not among them
 *   (access rules would have no owner, so refusing is the only safe answer).
 */
export function mergePolicies(members: readonly PolicyMember[], triggeringUserId: string): EffectivePolicy {
  if (members.length === 0) throw new Error("Cannot merge policies of an empty conversation.");
  const triggering = members.find((member) => member.userId === triggeringUserId);
  if (!triggering) throw new Error("The triggering member is not in the conversation.");

  const [firstRole, ...otherRoles] = members.map((member) => member.role);
  const strictestRole = mostRestrictiveRole(firstRole ?? triggering.role, ...otherRoles);

  // Behaviour comes from one member (models, reading level), with streaming
  // and tutor mode merged across everyone.
  const behaviorSource = mostRestrictiveMember(members, triggeringUserId);
  const behavior = copyPolicyData(behaviorSource.config.behavior);
  behavior.streamReplies = members.every((member) => member.config.behavior.streamReplies);
  behavior.tutorMode = strictestTutorMode(
    behavior.tutorMode,
    ...members.map((member) => member.config.behavior.tutorMode),
  );

  const merged: EffectivePolicy = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    access: copyPolicyData(triggering.config.access),
    content: mergeContent(members),
    behavior,
    tools: mergeTools(members),
    strictestRole,
    memberIds: [...new Set(members.map((member) => member.userId))],
    triggeredByUserId: triggeringUserId,
  };

  // Runtime re-check of the hard floors for the most restrictive role present.
  return clampToHardFloors(merged);
}

// ---------------------------------------------------------------------------
// Transparency for minors (PLAN.md §6.5)
// ---------------------------------------------------------------------------

/**
 * The sentence a teen or kid sees about what their parents can see, e.g.
 * "Your parents see: flagged messages and a weekly usage summary."
 *
 * @param oversight The member's own oversight settings.
 * @returns One plain-language sentence.
 */
export function describeParentVisibility(oversight: OversightConfig): string {
  const items: string[] = [];
  if (oversight.parentVisibility === "full") items.push("all your chats");
  if (oversight.parentVisibility === "flagged_only") items.push("flagged messages");
  if (oversight.weeklySummary) items.push("a weekly usage summary");

  if (items.length === 0) return "Your parents don't see your chats.";
  return `Your parents see: ${items.join(" and ")}.`;
}
