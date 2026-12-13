/**
 * The parents' area home (`/parents`, where safety-alert notifications
 * land): what needs attention first (undelivered alerts, then unreviewed
 * flagged items), pending requests, this week's usage per child, and links
 * to everything else.
 */
import type { ApprovalListResponse, FlaggedResponse, UsageResponse } from "@family-ai/shared";
import { BookUser, ClipboardList, Inbox, Newspaper, Settings2, ShieldAlert, Sparkles } from "lucide-react";
import { Link } from "react-router";
import { Screen } from "../../components/Screen.tsx";
import { ApprovalCard } from "../../components/parents/ApprovalCard.tsx";
import { Card, LinkRow, LoadState } from "../../components/parents/common.tsx";
import { FlaggedItemRow } from "../../components/parents/FlaggedItemRow.tsx";
import { StatTile, UsageBars } from "../../components/parents/UsageBars.tsx";
import { useChat, useDirectoryIndex } from "../../lib/chat-context.tsx";
import { formatCost } from "../../lib/format.ts";
import { useApi } from "../../lib/use-api.ts";

/** Flagged items shown on the home screen before "See all". */
const HOME_FLAGGED_COUNT = 5;

/** The parents' dashboard home. */
export function ParentsHomePage() {
  const me = useChat((s) => s.me);
  const directoryIndex = useDirectoryIndex();
  const flagged = useApi<FlaggedResponse>("/api/dashboard/flagged?limit=20");
  const approvals = useApi<ApprovalListResponse>("/api/approvals?status=pending");
  const usage = useApi<UsageResponse>("/api/dashboard/usage?days=7");

  const items = flagged.data?.items ?? [];
  const undelivered = items.filter((item) => item.alertUndelivered).length;
  const children = usage.data?.members.filter((member) => member.role !== "parent") ?? [];

  return (
    <Screen title="Parents" back="/">
      <div className="flex flex-col gap-4 p-4">
        {undelivered > 0 && (
          <p role="alert" className="rounded-2xl bg-red-600 p-4 font-medium text-white">
            {undelivered === 1 ? "1 safety alert" : `${undelivered} safety alerts`} never reached a parent's phone. Please look now.
          </p>
        )}

        <Card
          title="Needs attention"
          action={
            <Link to="/parents/flagged" className="text-sm text-indigo-600">
              See all
            </Link>
          }
        >
          <LoadState loading={!flagged.data} error={flagged.error} onRetry={flagged.reload} />
          {flagged.data && items.length === 0 && <p className="text-sm text-neutral-500">Nothing to review.</p>}
          <ul className="flex flex-col gap-2">
            {items.slice(0, Math.max(HOME_FLAGGED_COUNT, undelivered)).map((item) => (
              <FlaggedItemRow key={item.id} item={item} directoryIndex={directoryIndex} onChanged={flagged.reload} />
            ))}
          </ul>
          {flagged.data && flagged.data.unreviewedCount > HOME_FLAGGED_COUNT && (
            <p className="text-sm text-neutral-500">{flagged.data.unreviewedCount} unreviewed in total.</p>
          )}
        </Card>

        <Card
          title="Requests"
          action={
            <Link to="/parents/approvals" className="text-sm text-indigo-600">
              All requests
            </Link>
          }
        >
          <LoadState loading={!approvals.data} error={approvals.error} onRetry={approvals.reload} />
          {approvals.data?.approvals.length === 0 && <p className="text-sm text-neutral-500">No requests waiting.</p>}
          <ul className="flex flex-col gap-2">
            {approvals.data?.approvals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                directoryIndex={directoryIndex}
                canDecide={me.isAdmin}
                onDecided={approvals.reload}
              />
            ))}
          </ul>
        </Card>

        <Card title="Last 7 days">
          <LoadState loading={!usage.data} error={usage.error} onRetry={usage.reload} />
          {usage.data && children.length === 0 && <p className="text-sm text-neutral-500">No teens or kids in the family yet.</p>}
          {children.map((member) => {
            const name = directoryIndex.get(member.userId)?.displayName ?? "Member";
            return (
              <div key={member.userId} className="flex flex-col gap-2 border-t border-neutral-100 pt-3 first:border-0 first:pt-0">
                <Link to={`/parents/children/${member.userId}`} className="font-medium text-indigo-700">
                  {name}
                </Link>
                <div className="flex gap-2">
                  <StatTile value={String(member.totals.turns)} label="turns" />
                  <StatTile value={formatCost(member.totals.costMicros)} label="cost" />
                </div>
                <UsageBars usage={member} name={name} />
              </div>
            );
          })}
        </Card>

        <Card>
          <nav className="-my-2 flex flex-col divide-y divide-neutral-100">
            <LinkRow to="/parents/flagged" icon={<ShieldAlert className="size-5" />} label="Flagged items" detail={flagged.data ? String(flagged.data.unreviewedCount) : undefined} />
            <LinkRow to="/parents/approvals" icon={<Inbox className="size-5" />} label="Requests" />
            <LinkRow to="/parents/summaries" icon={<Newspaper className="size-5" />} label="Weekly summaries" />
            <LinkRow to="/parents/audit" icon={<ClipboardList className="size-5" />} label="Activity log" />
            {me.isAdmin && <LinkRow to="/parents/members" icon={<Settings2 className="size-5" />} label="Member settings" />}
            <LinkRow to="/parents/family" icon={<BookUser className="size-5" />} label="Family profile" />
            <LinkRow to="/parents/agent" icon={<Sparkles className="size-5" />} label="Assistant persona" />
          </nav>
        </Card>
      </div>
    </Screen>
  );
}
