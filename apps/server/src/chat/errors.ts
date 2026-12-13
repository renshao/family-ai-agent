/**
 * Expected, user-facing chat failures. Routes map each code to an HTTP status;
 * anything else is a bug and becomes a 500.
 */

/** Why a chat operation was refused. */
export type ChatErrorCode =
  /**
   * The conversation or message does not exist, belongs to another family, or
   * the caller is not a current member. Deliberately one code, so a caller
   * cannot probe which conversations exist.
   */
  | "not_found"
  /** The caller is a member but may not do this (e.g. a kid removing a parent). */
  | "forbidden"
  /** The request is well-formed but not allowed in this state (e.g. leaving an agent DM). */
  | "invalid_request";

/** HTTP status for each {@link ChatErrorCode}. */
export const CHAT_ERROR_STATUS = {
  not_found: 404,
  forbidden: 403,
  invalid_request: 400,
} as const satisfies Record<ChatErrorCode, number>;

/** An expected chat failure, safe to show to the caller. */
export class ChatError extends Error {
  /** Machine-readable reason. */
  readonly code: ChatErrorCode;

  /**
   * @param code Machine-readable reason.
   * @param message Human-readable explanation, safe to show to the user.
   */
  constructor(code: ChatErrorCode, message: string) {
    super(message);
    this.name = "ChatError";
    this.code = code;
  }
}

/** The single "not found" error, used for every lookup a caller may not see. */
export function notFound(what = "Conversation"): ChatError {
  return new ChatError("not_found", `${what} not found.`);
}
