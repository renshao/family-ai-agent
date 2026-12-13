/**
 * The requests inbox (`/parents/approvals`): pending requests first, then
 * decided ones. Admins approve or deny; other parents can read.
 */
import type { ApprovalListResponse } from "@family-ai/shared";
import { Screen } from "../../components/Screen.tsx";
import { ApprovalCard } from "../../components/parents/ApprovalCard.tsx";
import { LoadState } from "../../components/parents/common.tsx";
import { useChat, useDirectoryIndex } from "../../lib/chat-context.tsx";
import { useApi } from "../../lib/use-api.ts";

/** The approvals inbox screen. */
export function ApprovalsPage() {
  const me = useChat((s) => s.me);
  const directoryIndex = useDirectoryIndex();
  const { data, error, reload } = useApi<ApprovalListResponse>("/api/approvals");
  const pending = data?.approvals.filter((a) => a.status === "pending") ?? [];
  const decided = data?.approvals.filter((a) => a.status !== "pending") ?? [];

  return (
    <Screen title="Requests" back="/parents">
      <div className="flex flex-col gap-4 p-4">
        <LoadState loading={!data} error={error} onRetry={reload} />
        <section className="flex flex-col gap-2">
          <h2 className="font-semibold">Waiting for an answer</h2>
          {data && pending.length === 0 && <p className="text-sm text-neutral-500">Nothing waiting.</p>}
          <ul className="flex flex-col gap-2">
            {pending.map((approval) => (
              <ApprovalCard key={approval.id} approval={approval} directoryIndex={directoryIndex} canDecide={me.isAdmin} onDecided={reload} />
            ))}
          </ul>
        </section>
        {decided.length > 0 && (
          <section className="flex flex-col gap-2">
            <h2 className="font-semibold">Decided</h2>
            <ul className="flex flex-col gap-2">
              {decided.map((approval) => (
                <ApprovalCard key={approval.id} approval={approval} directoryIndex={directoryIndex} canDecide={false} onDecided={reload} />
              ))}
            </ul>
          </section>
        )}
      </div>
    </Screen>
  );
}
