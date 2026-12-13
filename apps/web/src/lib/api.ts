/**
 * Minimal JSON client for our own `/api` routes (not `/api/auth`, which the
 * better-auth client handles). Cookies are sent automatically (same origin).
 */

/** One field-level problem reported by the server (zod-style), e.g. for a 400. */
export type ApiIssue = {
  /** Path of the offending field in the request body, e.g. `["config", "tools", "webSearch"]`. */
  path: (string | number)[];
  /** Explanation safe to show next to the field. */
  message: string;
};

/** An API call that returned a non-2xx status. */
export class ApiError extends Error {
  /** HTTP status code. */
  readonly status: number;
  /** Machine-readable error code from the response body, if any. */
  readonly code: string | undefined;
  /** Field-level problems from the response body; empty when there are none. */
  readonly issues: ApiIssue[];

  constructor(status: number, code: string | undefined, message: string, issues: ApiIssue[] = []) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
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
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    code?: string;
    issues?: ApiIssue[];
  };
  if (!response.ok) {
    const issues = Array.isArray(body.issues) ? body.issues : [];
    // A 400 without a message still says what was wrong, from its first issue.
    const message = body.message ?? issues[0]?.message ?? "Something went wrong.";
    throw new ApiError(response.status, body.code ?? body.error, message, issues);
  }
  return body as T;
}
