/**
 * Message composer: an auto-growing text box with a send button and
 * `@mention` autocomplete. Typing `@` followed by letters shows matching
 * people (and the agent); tapping one inserts `@handle `. The server turns
 * handles into mention tokens, so the composer only deals in plain text.
 */
import { MESSAGE_BODY_MAX_LENGTH, type DirectoryEntry } from "@family-ai/shared";
import { ArrowUp } from "lucide-react";
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { cn } from "../lib/utils.ts";
import { Avatar } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";

/** Most suggestions shown at once. */
const MAX_SUGGESTIONS = 5;

/** Tallest the text box grows before it scrolls, in px (about six lines). */
const MAX_TEXTAREA_HEIGHT = 160;

/** The `@partial` being typed right before the caret, if any. Group 2 is the partial handle. */
const MENTION_AT_CARET = /(^|[^\w@])@([A-Za-z0-9_]{0,20})$/;

/** Props for {@link Composer}. */
export type ComposerProps = {
  /** People who can be suggested (already filtered: active, not me). */
  candidates: readonly DirectoryEntry[];
  /** Placeholder text, e.g. "Message Sage". */
  placeholder: string;
  /** Sends the text. */
  onSend: (body: string) => void;
};

/** The message composer. */
export function Composer(props: ComposerProps) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const textarea = useRef<HTMLTextAreaElement>(null);

  // Work out the mention being typed at the caret, if any.
  const query = useMemo(() => MENTION_AT_CARET.exec(text.slice(0, caret))?.[2]?.toLowerCase() ?? null, [text, caret]);
  const suggestions = useMemo(() => {
    if (query === null) return [];
    return props.candidates
      .filter((e) => e.handle.startsWith(query) || e.displayName.toLowerCase().startsWith(query))
      // The agent first: it's the most common mention.
      .sort((a, b) => (a.kind === b.kind ? a.handle.localeCompare(b.handle) : a.kind === "agent" ? -1 : 1))
      .slice(0, MAX_SUGGESTIONS);
  }, [query, props.candidates]);

  /** Replaces the `@partial` before the caret with the chosen handle. */
  function choose(entry: DirectoryEntry) {
    const before = text.slice(0, caret).replace(/@[A-Za-z0-9_]*$/, `@${entry.handle} `);
    const next = before + text.slice(caret);
    setText(next);
    setCaret(before.length);
    setHighlight(0);
    requestAnimationFrame(() => {
      const el = textarea.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
      resize(el);
    });
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const body = text.trim();
    if (!body) return;
    props.onSend(body);
    setText("");
    setCaret(0);
    requestAnimationFrame(() => textarea.current && resize(textarea.current));
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestions.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((h) => (h + step + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        choose(suggestions[highlight] ?? suggestions[0]!);
        return;
      }
    }
    // Enter sends on devices with a keyboard and mouse; on phones Enter is a new line.
    if (event.key === "Enter" && !event.shiftKey && window.matchMedia("(pointer: fine)").matches) {
      event.preventDefault();
      submit();
    }
  }

  return (
    <div className="relative">
      {suggestions.length > 0 && (
        <ul
          role="listbox"
          aria-label="Mention someone"
          className="absolute inset-x-2 bottom-full mb-2 overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-lg"
        >
          {suggestions.map((entry, i) => (
            <li key={entry.id} role="option" aria-selected={i === highlight}>
              <button
                type="button"
                // Keep focus (and the iOS keyboard) in the text box.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(entry)}
                className={cn("flex min-h-12 w-full items-center gap-3 px-3 text-left", i === highlight && "bg-neutral-100")}
              >
                <Avatar entry={entry} size="sm" />
                <span className="font-medium">{entry.displayName}</span>
                <span className="text-neutral-500">@{entry.handle}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} className="flex items-end gap-2 px-3 py-2">
        <textarea
          ref={textarea}
          rows={1}
          value={text}
          maxLength={MESSAGE_BODY_MAX_LENGTH}
          placeholder={props.placeholder}
          enterKeyHint="send"
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
            setHighlight(0);
            resize(e.target);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          className="max-h-40 min-h-11 flex-1 resize-none rounded-3xl border border-neutral-300 bg-white px-4 py-2.5 text-base leading-snug outline-none focus:border-indigo-500"
        />
        <Button type="submit" size="icon" className="shrink-0 rounded-full" disabled={!text.trim()} aria-label="Send">
          <ArrowUp className="size-5" />
        </Button>
      </form>
    </div>
  );
}

/** Grows the text box with its content, up to {@link MAX_TEXTAREA_HEIGHT}. */
function resize(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
}
