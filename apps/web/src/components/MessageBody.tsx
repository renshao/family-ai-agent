/**
 * Renders a stored message body: `<@uuid>` mention tokens become highlighted
 * @handles, web links become tappable, and line breaks are kept. Text is
 * always rendered as text (never as HTML).
 */
import { splitMentions, type DirectoryEntry } from "@family-ai/shared";
import { Fragment } from "react";
import { cn } from "../lib/utils.ts";

/** Matches http(s) links in plain text. */
const LINK = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;

/** A message body with mentions and links. */
export function MessageBody(props: {
  body: string;
  directory: readonly DirectoryEntry[];
  meId: string;
  /** Use light-on-dark styling (own messages on the brand colour). */
  inverted?: boolean;
}) {
  const segments = splitMentions(props.body, props.directory);
  return (
    // `wrap-anywhere` (overflow-wrap: anywhere), not `break-words`: only
    // `anywhere` lets long URLs and words shrink the bubble's min-content
    // width, so a fit-content bubble stays inside the screen instead of
    // growing to the longest unbroken string and scrolling sideways.
    <span className="wrap-anywhere whitespace-pre-wrap">
      {segments.map((segment, i) => {
        if (segment.kind === "mention") {
          const isMe = segment.id === props.meId;
          return (
            <span
              key={i}
              className={cn(
                "rounded px-0.5 font-medium",
                props.inverted ? "bg-white/20" : isMe ? "bg-amber-100 text-amber-900" : "text-indigo-700",
              )}
            >
              @{segment.target?.handle ?? "unknown"}
            </span>
          );
        }
        return <Fragment key={i}>{linkify(segment.text, props.inverted)}</Fragment>;
      })}
    </span>
  );
}

/** Splits text into plain parts and links. */
function linkify(text: string, inverted?: boolean) {
  return text.split(LINK).map((part, i) =>
    i % 2 === 1 ? (
      <a
        key={i}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className={cn("underline", inverted ? "text-white" : "text-indigo-700")}
      >
        {part}
      </a>
    ) : (
      part
    ),
  );
}
