/**
 * "Ask a parent for more time", offered right under the assistant's quiet
 * hours or out-of-turns notice. The notice lands where the member asked (the
 * main timeline or a thread, PLAN.md §11), so both screens render this under
 * their message list.
 */
import { isMinorRole, type ChatMessage } from "@family-ai/shared";
import { useState } from "react";
import { useChat } from "../lib/chat-context.tsx";
import { timeGateNoticeKind } from "../lib/time-gate-notice.ts";
import { AskForTime } from "./AskForTime.tsx";

/**
 * Shows the prompt when the newest message is a time-gate notice in reply to
 * this teen or kid. Only for the member whose message triggered it (in a
 * group, the notice is about whoever asked), and dismissable.
 *
 * @param props.messages The list on screen, oldest first.
 * @param props.meId The signed-in member's id.
 */
export function TimeGatePrompt(props: { messages: readonly ChatMessage[]; meId: string }) {
  const role = useChat((s) => s.me.role);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const last = props.messages.at(-1);
  const kind = last ? timeGateNoticeKind(last) : null;
  const trigger = props.messages.at(-2);
  if (!last || !kind || !isMinorRole(role) || dismissed === last.id || trigger?.senderUserId !== props.meId) return null;
  return (
    <div className="px-4 pb-4">
      <AskForTime kind={kind === "quiet_hours" ? "extra_time" : "extra_turns"} onClose={() => setDismissed(last.id)} />
    </div>
  );
}
