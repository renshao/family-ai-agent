/**
 * The per-member policy editor (admins): quiet hours per evening, daily
 * limits, content preset and categories, custom rules, behaviour, tools and
 * (for teens and kids) oversight.
 *
 * Hard floors (PLAN.md §6.4) are shown, not hidden: options a floor forbids
 * for this member's role are disabled with the reason next to them, using the
 * same tables the server enforces (`MAX_WEB_SEARCH_BY_ROLE`,
 * `MAX_CALENDAR_BY_ROLE`, `MIN_SELF_HARM_ACTION_BY_ROLE`), and
 * `policyViolationsForRole` is run live before saving. The server checks
 * everything again; its field errors are shown next to the field.
 */
import {
  CALENDAR_LEVELS,
  CONTENT_CATEGORIES,
  CONTENT_PRESETS,
  MAX_CALENDAR_BY_ROLE,
  MAX_WEB_SEARCH_BY_ROLE,
  MIN_SELF_HARM_ACTION_BY_ROLE,
  MODERATION_ACTIONS,
  NOTIFY_PARENT_ON,
  PARENT_VISIBILITIES,
  READING_LEVELS,
  TUTOR_MODES,
  WEB_SEARCH_MODES,
  WEEKDAYS,
  defaultPolicyConfig,
  isMinorRole,
  lowestCalendarLevel,
  policyViolationsForRole,
  strictestAction,
  strictestWebSearchMode,
  type ContentCategory,
  type ContentPreset,
  type PolicyConfig,
  type Role,
} from "@family-ai/shared";
import { Lock } from "lucide-react";
import type { ReactNode } from "react";
import { dayName } from "../../lib/format.ts";
import { Input } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";
import { Card } from "./common.tsx";

/** Field errors from the server, keyed by dotted path (e.g. "tools.webSearch"). */
export type FieldErrors = Record<string, string>;

/** Parent-facing names for content categories. */
const CATEGORY_LABELS: Record<ContentCategory, string> = {
  sexEducation: "Sex education (factual health, puberty, consent)",
  violence: "Violence",
  selfHarm: "Self-harm",
  hate: "Hate",
  harassment: "Harassment and bullying",
  illicit: "Drugs, alcohol and crime",
  profanity: "Swearing",
  matureThemes: "Mature themes",
};

/** Parent-facing names for actions. */
const ACTION_LABELS = { allow: "Allow", flag: "Allow, but flag for parents", block: "Block" } as const;

/** Labels for the other enumerations. */
const LABELS: Record<string, string> = {
  off: "Off",
  guide: "Guide (hints first)",
  strict: "Strict (never gives the answer)",
  adult: "Adult",
  teen: "Teen",
  child: "Child",
  open: "Open",
  safe: "Safe search",
  allowlist: "Only approved sites",
  none: "None",
  read: "Can read",
  propose: "Can suggest events (a parent approves)",
  write: "Can add events",
  full: "Everything",
  flagged_only: "Only flagged messages",
  distress: "Only distress (always on)",
  block: "Blocked messages and distress",
  flag: "Flagged messages, blocks and distress",
  relaxed: "Relaxed",
  standard: "Standard",
};

/**
 * Category actions for each preset: the role defaults (PLAN.md §6.5). A
 * preset is only a shortcut; the categories are what's enforced.
 */
function presetCategories(preset: ContentPreset, role: Role): PolicyConfig["content"]["categories"] {
  const source = preset === "strict" ? "kid" : preset === "standard" ? "teen" : "parent";
  const categories = { ...defaultPolicyConfig(source).content.categories };
  // Never below this member's self-harm floor.
  categories.selfHarm = strictestAction(categories.selfHarm, MIN_SELF_HARM_ACTION_BY_ROLE[role]);
  return categories;
}

/** Props for {@link PolicyEditor}. */
export type PolicyEditorProps = {
  /** The member's role: decides which options the hard floors lock. */
  role: Role;
  /** Display name, for explanations. */
  name: string;
  /** The config being edited. */
  config: PolicyConfig;
  /** Called with the next config on every change. */
  onChange: (config: PolicyConfig) => void;
  /** Server field errors by dotted path. */
  errors: FieldErrors;
};

/** The whole policy form. */
export function PolicyEditor(props: PolicyEditorProps) {
  const { config, role } = props;
  const minor = isMinorRole(role);
  /** Applies a change to a copy of the config. */
  const update = (change: (draft: PolicyConfig) => void) => {
    const draft = JSON.parse(JSON.stringify(config)) as PolicyConfig;
    change(draft);
    props.onChange(draft);
  };
  const liveViolations = policyViolationsForRole(config, role);
  const maxSearch = MAX_WEB_SEARCH_BY_ROLE[role];
  const maxCalendar = MAX_CALENDAR_BY_ROLE[role];
  const minSelfHarm = MIN_SELF_HARM_ACTION_BY_ROLE[role];
  const roleWord = role === "kid" ? "kids" : role === "teen" ? "teens" : "parents";

  return (
    <div className="flex flex-col gap-4">
      {liveViolations.length > 0 && (
        <ul role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">
          {liveViolations.map((violation) => (
            <li key={violation}>{violation}</li>
          ))}
        </ul>
      )}

      <Card title="Quiet hours">
        <p className="text-sm text-neutral-500">
          Each night starts in the evening of the day shown and ends the next morning. {props.name} can't use the assistant then, and
          notifications are silent.
        </p>
        {WEEKDAYS.map((day) => {
          const window = config.access.quietHours[day];
          return (
            <div key={day} className="flex flex-wrap items-center gap-2">
              <span className="w-24 text-sm font-medium">{dayName(day)}</span>
              <input
                type="checkbox"
                className="size-5"
                aria-label={`Quiet hours on ${dayName(day)} night`}
                checked={window !== null}
                onChange={(e) =>
                  update((d) => {
                    d.access.quietHours[day] = e.target.checked ? { start: "21:00", end: "07:00" } : null;
                  })
                }
              />
              {window && (
                <>
                  <Input
                    type="time"
                    className="w-28"
                    aria-label={`${dayName(day)} quiet hours start`}
                    value={window.start}
                    onChange={(e) => update((d) => void (d.access.quietHours[day] = { ...window, start: e.target.value }))}
                  />
                  <span className="text-sm text-neutral-500">to</span>
                  <Input
                    type="time"
                    className="w-28"
                    aria-label={`${dayName(day)} quiet hours end`}
                    value={window.end}
                    onChange={(e) => update((d) => void (d.access.quietHours[day] = { ...window, end: e.target.value }))}
                  />
                </>
              )}
              <FieldError errors={props.errors} path={`access.quietHours.${day}`} />
            </div>
          );
        })}
      </Card>

      <Card title="Daily limits">
        <NullableNumber
          label="Turns per day"
          description="How many times a day the assistant answers. Empty means no limit."
          value={config.access.dailyTurnLimit}
          step={1}
          onChange={(value) => update((d) => void (d.access.dailyTurnLimit = value === null ? null : Math.round(value)))}
        />
        <FieldError errors={props.errors} path="access.dailyTurnLimit" />
        <NullableNumber
          label="Spending cap per day (US$)"
          description={`A hidden backstop on model costs. ${props.name} is just told the assistant needs a rest. Empty means no cap.`}
          value={config.access.dailyCostCapUsd}
          step={0.5}
          onChange={(value) => update((d) => void (d.access.dailyCostCapUsd = value))}
        />
        <FieldError errors={props.errors} path="access.dailyCostCapUsd" />
      </Card>

      <Card title="Content">
        <Select
          label="Preset"
          description="A shortcut that sets every category below. You can then change single categories."
          value={config.content.preset}
          options={CONTENT_PRESETS.map((preset) => ({ value: preset, label: LABELS[preset] ?? preset }))}
          onChange={(preset) =>
            update((d) => {
              d.content.preset = preset;
              d.content.categories = presetCategories(preset, role);
            })
          }
        />
        <p className="text-sm text-neutral-500">Sexual content is always blocked for everyone, whatever you choose here.</p>
        {CONTENT_CATEGORIES.map((category) => (
          <div key={category}>
            <Select
              label={CATEGORY_LABELS[category]}
              value={config.content.categories[category]}
              options={MODERATION_ACTIONS.map((action) => ({
                value: action,
                label: ACTION_LABELS[action],
                // Hard floor 2: self-harm can't be allowed for minors.
                disabled: category === "selfHarm" && strictestAction(action, minSelfHarm) !== action,
              }))}
              onChange={(action) => update((d) => void (d.content.categories[category] = action))}
            />
            {category === "selfHarm" && minor && (
              <Locked>Self-harm is always at least flagged for {roleWord}, and signs of distress always alert parents.</Locked>
            )}
            <FieldError errors={props.errors} path={`content.categories.${category}`} />
          </div>
        ))}
        <label className="flex flex-col gap-1.5 text-sm font-medium text-neutral-700">
          Your own rules (one per line, up to 20)
          <textarea
            className="min-h-24 rounded-xl border border-neutral-300 p-3 text-base font-normal"
            value={config.content.customRules.join("\n")}
            placeholder="No spoilers for the book we're reading"
            onChange={(e) =>
              update((d) => {
                d.content.customRules = e.target.value.split("\n").filter((line, i, all) => line.trim() !== "" || i === all.length - 1);
              })
            }
            onBlur={() => update((d) => void (d.content.customRules = d.content.customRules.map((r) => r.trim()).filter(Boolean)))}
          />
        </label>
        <FieldError errors={props.errors} path="content.customRules" prefix />
      </Card>

      <Card title="How the assistant talks">
        <Select
          label="Homework help (tutor mode)"
          value={config.behavior.tutorMode}
          options={TUTOR_MODES.map((mode) => ({ value: mode, label: LABELS[mode] ?? mode }))}
          onChange={(mode) => update((d) => void (d.behavior.tutorMode = mode))}
        />
        <Select
          label="Reading level"
          value={config.behavior.readingLevel}
          options={READING_LEVELS.map((level) => ({ value: level, label: LABELS[level] ?? level }))}
          onChange={(level) => update((d) => void (d.behavior.readingLevel = level))}
        />
        <Switch
          label="Show replies as they're written"
          description={minor ? `Replies to ${roleWord} are always checked before anyone sees them, so this has no effect when they're in the chat.` : undefined}
          checked={config.behavior.streamReplies}
          onChange={(on) => update((d) => void (d.behavior.streamReplies = on))}
        />
        <p className="text-xs text-neutral-500">
          Models: {config.behavior.models.chat} (chat), {config.behavior.models.moderation} (safety checks). Changing models needs the
          safety test suite, so it isn't offered here.
        </p>
      </Card>

      <Card title="Tools">
        <Select
          label="Web search"
          value={config.tools.webSearch}
          options={WEB_SEARCH_MODES.map((mode) => ({
            value: mode,
            label: LABELS[mode] ?? mode,
            // Hard floor 4.
            disabled: strictestWebSearchMode(mode, maxSearch) !== mode,
          }))}
          onChange={(mode) => update((d) => void (d.tools.webSearch = mode))}
        />
        {maxSearch !== "open" && <Locked>Web search is at most “{LABELS[maxSearch]}” for {roleWord}.</Locked>}
        <FieldError errors={props.errors} path="tools.webSearch" />
        {config.tools.webSearch === "allowlist" && (
          <label className="flex flex-col gap-1.5 text-sm font-medium text-neutral-700">
            Approved sites (one per line; subdomains included)
            <textarea
              className="min-h-24 rounded-xl border border-neutral-300 p-3 font-mono text-sm font-normal"
              value={config.tools.domainAllowlist.join("\n")}
              onChange={(e) => update((d) => void (d.tools.domainAllowlist = e.target.value.split("\n")))}
              onBlur={() =>
                update((d) => void (d.tools.domainAllowlist = d.tools.domainAllowlist.map((x) => x.trim().toLowerCase()).filter(Boolean)))
              }
            />
          </label>
        )}
        <FieldError errors={props.errors} path="tools.domainAllowlist" prefix />
        <Switch label="Make pictures" checked={config.tools.imageGen} onChange={(on) => update((d) => void (d.tools.imageGen = on))} />
        <Select
          label="Family calendar"
          value={config.tools.calendar}
          options={CALENDAR_LEVELS.map((level) => ({
            value: level,
            label: LABELS[level] ?? level,
            // Hard floor 5.
            disabled: lowestCalendarLevel(level, maxCalendar) !== level,
          }))}
          onChange={(level) => update((d) => void (d.tools.calendar = level))}
        />
        {maxCalendar !== "write" && <Locked>Kids can at most suggest events; a parent approves them.</Locked>}
        <FieldError errors={props.errors} path="tools.calendar" />
        <Switch label="Read replies aloud" checked={config.tools.tts} onChange={(on) => update((d) => void (d.tools.tts = on))} />
      </Card>

      {minor && (
        <Card title="What parents see">
          <Select
            label="Parents can read"
            description={`${props.name} sees this on their Me screen.`}
            value={config.oversight.parentVisibility}
            options={PARENT_VISIBILITIES.map((v) => ({ value: v, label: LABELS[v] ?? v }))}
            onChange={(v) => update((d) => void (d.oversight.parentVisibility = v))}
          />
          <Select
            label="Alert parents about"
            value={config.oversight.notifyParentOn}
            options={NOTIFY_PARENT_ON.map((v) => ({ value: v, label: LABELS[v] ?? v }))}
            onChange={(v) => update((d) => void (d.oversight.notifyParentOn = v))}
          />
          <Locked>Signs of distress always alert parents, whatever you pick.</Locked>
          <Switch
            label="Weekly summary"
            description="Numbers only (turns, cost, flags), every Monday morning."
            checked={config.oversight.weeklySummary}
            onChange={(on) => update((d) => void (d.oversight.weeklySummary = on))}
          />
        </Card>
      )}
    </div>
  );
}

/** A labelled `<select>` whose options can be individually disabled. */
function Select<T extends string>(props: {
  label: string;
  description?: string;
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <label className="flex flex-col gap-1.5 text-sm font-medium text-neutral-700">
      {props.label}
      {props.description && <span className="font-normal text-neutral-500">{props.description}</span>}
      <select
        className="min-h-11 rounded-xl border border-neutral-300 bg-white px-3 text-base font-normal"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value as T)}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
            {option.disabled ? " (locked)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A number input where empty means null ("no limit"). */
function NullableNumber(props: { label: string; description: string; value: number | null; step: number; onChange: (value: number | null) => void }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm font-medium text-neutral-700">
      {props.label}
      <span className="font-normal text-neutral-500">{props.description}</span>
      <Input
        type="number"
        inputMode="decimal"
        min={props.step}
        step={props.step}
        className="w-32"
        value={props.value ?? ""}
        onChange={(e) => props.onChange(e.target.value === "" ? null : Number(e.target.value))}
      />
    </label>
  );
}

/** A hard-floor explanation next to a locked option. */
function Locked(props: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-xs text-neutral-500">
      <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden /> <span>{props.children}</span>
    </p>
  );
}

/** The server's error for `path` (or, with `prefix`, for anything under it), if any. */
function FieldError(props: { errors: FieldErrors; path: string; prefix?: boolean }) {
  const messages = Object.entries(props.errors)
    .filter(([key]) => key === props.path || (props.prefix === true && key.startsWith(`${props.path}.`)))
    .map(([, message]) => message);
  if (messages.length === 0) return null;
  return (
    <p role="alert" className="text-sm text-red-700">
      {messages.join(" ")}
    </p>
  );
}
