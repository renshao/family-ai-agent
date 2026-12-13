/**
 * Minimal JSON client for our own `/api` routes (not `/api/auth`, which the
 * better-auth client handles). Cookies are sent automatically (same origin).
 */

/** An API call that returned a non-2xx status. */
export class ApiError extends Error {
  /** HTTP status code. */
  readonly status: number;
  /** Machine-readable error code from the response body, if any. */
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Calls an API route and returns the parsed JSON body.
 *
 * @param path Path starting with `/api/`.
 * @param init Fetch options; a `json` body is serialized for you.
 * @throws ApiError on any non-2xx response, with the server's message when it sent one.
 */
export async function api<T>(path: string, init: { method?: string; json?: unknown } = {}): Promise<T> {
  const response = await fetch(path, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: init.json === undefined ? undefined : { "Content-Type": "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string; code?: string };
  if (!response.ok) {
    throw new ApiError(response.status, body.code ?? body.error, body.message ?? "Something went wrong.");
  }
  return body as T;
}
