/**
 * All flagged, blocked and distress items (`/parents/flagged`): unreviewed
 * by default, or everything, with paging. Undelivered alerts always come first.
 */
import type { FlaggedItem, FlaggedResponse } from "@family-ai/shared";
import { useEffect, useState } from "react";
import { Screen } from "../../components/Screen.tsx";
import { LoadState } from "../../components/parents/common.tsx";
import { FlaggedItemRow } from "../../components/parents/FlaggedItemRow.tsx";
import { Button } from "../../components/ui/button.tsx";
import { ApiError, api } from "../../lib/api.ts";
import { useDirectoryIndex } from "../../lib/chat-context.tsx";
import { cn } from "../../lib/utils.ts";

/** The flagged items screen. */
export function FlaggedPage() {
  const directoryIndex = useDirectoryIndex();
  const [include, setInclude] = useState<"unreviewed" | "all">("unreviewed");
  const [items, setItems] = useState<FlaggedItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  // (Re)load the first page whenever the filter changes or an item is reviewed.
  useEffect(() => {
    let cancelled = false;
    api<FlaggedResponse>(`/api/dashboard/flagged?include=${include}`)
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setCursor(page.nextCursor);
        setError(null);
      })
      .catch((err: unknown) => !cancelled && setError(err instanceof ApiError ? err.message : "Couldn't load."));
    return () => {
      cancelled = true;
    };
  }, [include, version]);

  async function loadMore() {
    if (!cursor) return;
    try {
      const page = await api<FlaggedResponse>(`/api/dashboard/flagged?include=${include}&before=${cursor}`);
      setItems((current) => {
        const seen = new Set((current ?? []).map((item) => item.id));
        return [...(current ?? []), ...page.items.filter((item) => !seen.has(item.id))];
      });
      setCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load more.");
    }
  }

  return (
    <Screen title="Flagged items" back="/parents">
      <div className="flex flex-col gap-3 p-4">
        <div className="flex gap-2" role="tablist">
          {(["unreviewed", "all"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={include === value}
              onClick={() => setInclude(value)}
              className={cn("min-h-9 rounded-full px-4 text-sm font-medium", include === value ? "bg-neutral-900 text-white" : "bg-neutral-100")}
            >
              {value === "unreviewed" ? "To review" : "All"}
            </button>
          ))}
        </div>
        <p className="text-sm text-neutral-500">
          Only the type of problem is listed here, never the message. Open the conversation to see it, if that child's settings allow it.
        </p>
        <LoadState loading={items === null} error={error} onRetry={() => setVersion((v) => v + 1)} />
        {items?.length === 0 && <p className="text-sm text-neutral-500">Nothing here.</p>}
        <ul className="flex flex-col gap-2">
          {items?.map((item) => (
            <FlaggedItemRow key={item.id} item={item} directoryIndex={directoryIndex} onChanged={() => setVersion((v) => v + 1)} />
          ))}
        </ul>
        {cursor && (
          <Button variant="outline" onClick={() => void loadMore()}>
            Load older
          </Button>
        )}
      </div>
    </Screen>
  );
}
