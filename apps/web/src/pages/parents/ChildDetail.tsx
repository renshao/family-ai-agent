/**
 * One child in the parents' area (`/parents/children/:id`): usage over 7 or
 * 30 days, what their oversight setting lets parents read, the
 * conversations that setting allows opening, and their sign-in links for
 * other devices.
 */
import type {
  ChildConversationsResponse,
  DeviceLinkHistoryResponse,
  DeviceLinkState,
  ParentVisibility,
  UsageResponse,
} from "@family-ai/shared";
import { MessageCircle, ShieldAlert, Users } from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { DeviceLinkMaker } from "../../components/DeviceLinkMaker.tsx";
import { Screen } from "../../components/Screen.tsx";
import { Card, LoadState, Pill } from "../../components/parents/common.tsx";
import { StatTile, UsageBars } from "../../components/parents/UsageBars.tsx";
import { useAgent, useChat, useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatCost, formatDateTime } from "../../lib/format.ts";
import { useApi } from "../../lib/use-api.ts";
import { cn } from "../../lib/utils.ts";

/** What each visibility setting means for the reading parent. */
export const VISIBILITY_EXPLANATIONS: Record<ParentVisibility, string> = {
  full: "You can read all of their chats.",
  flagged_only: "You can read flagged messages and a few messages around them. Everything else stays private.",
  none: "Their chats are private. You still get safety alerts and the weekly summary (if it's on).",
};

/** The child detail screen. */
export function ChildDetailPage() {
  const { id = "" } = useParams();
  const directoryIndex = useDirectoryIndex();
  const agent = useAgent();
  const [days, setDays] = useState<7 | 30>(7);
  const usage = useApi<UsageResponse>(`/api/dashboard/usage?days=${days}`);
  const conversations = useApi<ChildConversationsResponse>(`/api/dashboard/children/${id}/conversations`);
  const child = directoryIndex.get(id);
  const member = usage.data?.members.find((m) => m.userId === id);
  const name = child?.displayName ?? "Child";

  return (
    <Screen title={name} back="/parents">
      <div className="flex flex-col gap-4 p-4">
        <Card
          title="Usage"
          action={
            <div className="flex gap-1" role="tablist" aria-label="Period">
              {([7, 30] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={days === value}
                  onClick={() => setDays(value)}
                  className={cn("min-h-9 rounded-full px-3 text-sm", days === value ? "bg-neutral-900 text-white" : "bg-neutral-100")}
                >
                  {value} days
                </button>
              ))}
            </div>
          }
        >
          <LoadState loading={!usage.data} error={usage.error} onRetry={usage.reload} />
          {member && (
            <>
              <div className="flex gap-2">
                <StatTile value={String(member.totals.turns)} label="turns" />
                <StatTile value={formatCost(member.totals.costMicros)} label="cost" />
                <StatTile value={member.dailyTurnLimit === null ? "none" : String(member.dailyTurnLimit)} label="daily limit" />
              </div>
              <UsageBars usage={member} name={name} />
            </>
          )}
        </Card>

        <Card title="Chats">
          <LoadState loading={!conversations.data} error={conversations.error} onRetry={conversations.reload} />
          {conversations.data && (
            <p className="text-sm text-neutral-600">{VISIBILITY_EXPLANATIONS[conversations.data.parentVisibility]}</p>
          )}
          {conversations.data?.parentVisibility !== "none" && conversations.data?.conversations.length === 0 && (
            <p className="text-sm text-neutral-500">Nothing to show.</p>
          )}
          <ul className="flex flex-col divide-y divide-neutral-100">
            {conversations.data?.conversations.map((conversation) => (
              <li key={conversation.id}>
                <Link to={`/parents/children/${id}/c/${conversation.id}`} className="flex min-h-12 items-center gap-3 py-2">
                  {conversation.kind === "agent_dm" ? (
                    <MessageCircle className="size-5 text-violet-600" aria-hidden />
                  ) : (
                    <Users className="size-5 text-neutral-500" aria-hidden />
                  )}
                  <span className="flex-1">
                    <span className="block font-medium">
                      {conversation.kind === "agent_dm" ? `Private chat with ${agent?.displayName ?? "the assistant"}` : (conversation.title ?? "Group")}
                    </span>
                    {conversation.lastMessageAt && (
                      <span className="block text-xs text-neutral-500">Last message {formatDateTime(conversation.lastMessageAt)}</span>
                    )}
                  </span>
                  {conversation.flaggedCount > 0 && (
                    <Pill tone="amber">
                      <ShieldAlert className="size-3.5" aria-hidden /> {conversation.flaggedCount}
                    </Pill>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
        <DevicesCard childId={id} name={name} />
      </div>
    </Screen>
  );
}

/** Words for each device link state. */
const DEVICE_LINK_STATE_LABELS: Record<DeviceLinkState, string> = {
  open: "Not used yet",
  used: "Used",
  expired: "Expired unused",
  replaced: "Replaced by a newer link",
};

/**
 * The child's sign-in links for other devices: every parent sees when one was
 * made and used (the same events that push a "new device" alert). Admins can
 * also make one here, e.g. for a child who lost their phone and can't sign in
 * anywhere.
 */
function DevicesCard(props: { childId: string; name: string }) {
  const me = useChat((s) => s.me);
  const history = useApi<DeviceLinkHistoryResponse>(`/api/device-links/members/${props.childId}`);
  const links = history.data?.links ?? [];

  return (
    <Card title="Devices">
      <p className="text-sm text-neutral-600">
        Sign-in links for {props.name}'s other devices. You get an alert whenever one is used.
      </p>
      <LoadState loading={!history.data} error={history.error} onRetry={history.reload} />
      {history.data && links.length === 0 && <p className="text-sm text-neutral-600">No sign-in links yet.</p>}
      {links.length > 0 && (
        <ul className="flex flex-col gap-2 text-sm">
          {links.map((link) => (
            <li key={link.id} className="flex items-center justify-between gap-2">
              <span>
                {formatDateTime(link.createdAt)} · made by {link.madeBySelf ? props.name : (link.madeBy ?? "a parent")}
                {link.usedAt ? ` · used ${formatDateTime(link.usedAt)}` : ""}
              </span>
              <Pill tone={link.state === "used" ? "amber" : "neutral"}>{DEVICE_LINK_STATE_LABELS[link.state]}</Pill>
            </li>
          ))}
        </ul>
      )}
      {me.isAdmin && (
        <DeviceLinkMaker
          endpoint={`/api/device-links/members/${props.childId}`}
          buttonLabel={`Make a sign-in link for ${props.name}`}
          forWhom={props.name}
          onMade={history.reload}
        />
      )}
    </Card>
  );
}
