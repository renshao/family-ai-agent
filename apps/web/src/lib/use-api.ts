/**
 * A tiny data-loading hook for screens that read one API resource: loads on
 * mount and whenever the path changes, and offers a `reload` after a change.
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api.ts";

/** State of one loaded resource. */
export type Loaded<T> = {
  /** The response body, or null until loaded (or after an error). */
  data: T | null;
  /** A message to show when loading failed, or null. */
  error: string | null;
  /** HTTP status of the failure (e.g. 403), or null. */
  status: number | null;
  /** Fetches again, keeping the current data on screen meanwhile. */
  reload: () => void;
};

/**
 * Loads `path` (a GET on our API). Pass null to load nothing (e.g. until an id is known).
 *
 * @returns The current {@link Loaded} state.
 */
export function useApi<T>(path: string | null): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api<T>(path)
      .then((body) => {
        if (cancelled) return;
        setData(body);
        setError(null);
        setStatus(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? err.message : "Couldn't load this. Check your connection.");
        setStatus(err instanceof ApiError ? err.status : null);
      });
    return () => {
      cancelled = true;
    };
  }, [path, version]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);
  return { data, error, status, reload };
}
