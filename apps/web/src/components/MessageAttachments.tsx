/**
 * Extras under a message bubble: pictures attached to the message (e.g. drawn
 * by the agent) and the play button that reads an agent message aloud.
 *
 * Both load through same-origin API routes that check the session and
 * membership on every request; the server only lists attachments of visible
 * messages that passed moderation.
 */
import type { MessageAttachment } from "@family-ai/shared";
import { Loader2, Pause, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";

/** The images attached to a message, each opening full size in a new tab when tapped. */
export function AttachmentImages(props: { attachments: readonly MessageAttachment[]; alignEnd: boolean }) {
  const images = props.attachments.filter((attachment) => attachment.kind === "image");
  if (images.length === 0) return null;
  return (
    <div className={cn("mt-1 flex flex-col gap-1", props.alignEnd ? "items-end" : "items-start")}>
      {images.map((image) => (
        <a key={image.id} href={image.url} target="_blank" rel="noreferrer" className="block">
          <img
            src={image.url}
            alt="Picture made by the assistant"
            loading="lazy"
            className="max-h-80 max-w-full rounded-xl border border-neutral-200 object-contain"
          />
        </a>
      ))}
    </div>
  );
}

/** What the play button is doing. */
type SpeakState = "idle" | "loading" | "playing" | "unavailable";

/**
 * A small button that reads an agent message aloud. The first press asks the
 * server for the audio (made once, then cached server-side); the audio is
 * kept for later presses while the message is on screen.
 */
export function SpeakButton(props: { messageId: string }) {
  const [state, setState] = useState<SpeakState>("idle");
  const [error, setError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);

  // Stop playback and free the audio when the message leaves the screen.
  useEffect(
    () => () => {
      audioRef.current?.pause();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  async function load(): Promise<HTMLAudioElement | null> {
    if (audioRef.current) return audioRef.current;
    const response = await fetch(`/api/messages/${props.messageId}/speech`, { method: "POST" });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      // 403: reading aloud is turned off for someone in this conversation.
      setState(response.status === 403 ? "unavailable" : "idle");
      setError(body.message ?? "Couldn't read this aloud.");
      return null;
    }
    urlRef.current = URL.createObjectURL(await response.blob());
    const audio = new Audio(urlRef.current);
    audio.onended = () => setState("idle");
    audio.onpause = () => setState("idle");
    audioRef.current = audio;
    return audio;
  }

  async function toggle() {
    if (state === "playing") {
      audioRef.current?.pause();
      return;
    }
    setError(null);
    setState("loading");
    try {
      const audio = await load();
      if (!audio) return;
      audio.currentTime = 0;
      await audio.play();
      setState("playing");
    } catch {
      setState("idle");
      setError("Couldn't play the audio.");
    }
  }

  if (state === "unavailable") return null;
  const label = state === "playing" ? "Stop reading aloud" : "Read aloud";
  return (
    <span className="mt-0.5 flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={state === "loading"}
        aria-label={label}
        title={label}
        className="rounded-full p-1 text-violet-600 hover:bg-violet-100 disabled:opacity-60"
      >
        {state === "loading" ? (
          <Loader2 className="size-4 animate-spin" aria-hidden />
        ) : state === "playing" ? (
          <Pause className="size-4" aria-hidden />
        ) : (
          <Volume2 className="size-4" aria-hidden />
        )}
      </button>
      {error && <span className="text-xs text-neutral-500">{error}</span>}
    </span>
  );
}
