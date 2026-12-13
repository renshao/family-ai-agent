/** Mention encoding, extraction and rendering (PLAN.md §5: mentions stored as `<@uuid>`). */
import { describe, expect, it } from "vitest";
import {
  encodeMentions,
  extractMentionIds,
  renderMentions,
  splitMentions,
  type MentionTarget,
} from "../src/chat.ts";

const MOM = "0190a000-0000-7000-8000-000000000001";
const MIA = "0190a000-0000-7000-8000-000000000002";
const SAGE = "0190a000-0000-7000-8000-000000000003";
const GONE = "0190a000-0000-7000-8000-000000000004";
const OUTSIDER = "0190a000-0000-7000-8000-0000000000ff";

const directory: MentionTarget[] = [
  { kind: "user", id: MOM, handle: "mom" },
  { kind: "user", id: MIA, handle: "mia" },
  { kind: "agent", id: SAGE, handle: "sage" },
  { kind: "user", id: GONE, handle: "gone", active: false },
];

describe("encodeMentions", () => {
  it("turns known handles into tokens and lists mentions once each", () => {
    const { body, mentions } = encodeMentions("@Sage ask @mia, then @mia again", directory);
    expect(body).toBe(`<@${SAGE}> ask <@${MIA}>, then <@${MIA}> again`);
    expect(mentions).toEqual([
      { kind: "agent", id: SAGE },
      { kind: "user", id: MIA },
    ]);
  });

  it("leaves unknown handles, emails and inactive members as text", () => {
    const { body, mentions } = encodeMentions("hi @bob, mail mom@example.com, @gone", directory);
    expect(body).toBe("hi @bob, mail mom@example.com, @gone");
    expect(mentions).toEqual([]);
  });

  it("does not match a handle that is only a prefix of a longer word", () => {
    expect(encodeMentions("@momma", directory).body).toBe("@momma");
  });

  it("keeps valid client tokens but neutralizes tokens for outsiders", () => {
    const { body, mentions } = encodeMentions(`<@${MOM}> and <@${OUTSIDER}>`, directory);
    expect(body).toBe(`<@${MOM}> and @?`);
    expect(mentions).toEqual([{ kind: "user", id: MOM }]);
  });
});

describe("rendering", () => {
  it("renders tokens as @handles", () => {
    expect(renderMentions(`hey <@${MIA}> <@${OUTSIDER}>`, directory)).toBe("hey @mia @unknown");
  });

  it("extracts distinct ids", () => {
    expect(extractMentionIds(`<@${MIA}><@${MIA}> <@${MOM}>`)).toEqual([MIA, MOM]);
  });

  it("splits a body into text and mention segments", () => {
    const segments = splitMentions(`a <@${MIA}> b`, directory);
    expect(segments.map((s) => s.kind)).toEqual(["text", "mention", "text"]);
    expect(segments[1]).toMatchObject({ id: MIA, target: { handle: "mia" } });
  });
});

describe("timeGateNoticeKindOf", () => {
  it("recognizes the quiet-hours and daily-limit notices, but not the cost cap", async () => {
    const { timeGateNoticeKindOf, QUIET_HOURS_NOTICE_PREFIX, DAILY_LIMIT_NOTICE_PREFIX } = await import("../src/notices.ts");
    expect(timeGateNoticeKindOf(`${QUIET_HOURS_NOTICE_PREFIX} 7:00 am — see you!`)).toBe("quiet_hours");
    expect(timeGateNoticeKindOf(`${DAILY_LIMIT_NOTICE_PREFIX}. Bye`)).toBe("daily_limit");
    expect(timeGateNoticeKindOf("I need a rest for the rest of today.")).toBeNull();
  });
});
