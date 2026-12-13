/**
 * Errors raised by the policy engine for expected, user-facing failures (as
 * opposed to bugs or outages). Routes map each code to an HTTP status.
 */

/** Why a policy operation failed. */
export type PolicyErrorCode =
  /** The member doesn't exist in this family (or exists only in another one). */
  | "member_not_found"
  /** The config breaks the policy shape or the member's role's hard floors. */
  | "invalid_policy"
  /** The acting member is not an active admin of this family. */
  | "forbidden"
  /** The triggering member is not a current member of the conversation. */
  | "not_in_conversation"
  /** A grant's amount or expiry is out of bounds. */
  | "invalid_grant";

/** One problem with submitted data, located like a zod issue. */
export type PolicyIssue = {
  /** Path of the offending field, e.g. `["tools", "webSearch"]`. */
  path: PropertyKey[];
  /** Plain-language explanation, safe to show to a parent. */
  message: string;
};

/** An expected policy failure with a machine-readable code. */
export class PolicyError extends Error {
  /** Machine-readable reason. */
  readonly code: PolicyErrorCode;
  /** Field-level problems for `invalid_policy` and `invalid_grant`; empty otherwise. */
  readonly issues: PolicyIssue[];

  /**
   * @param code Machine-readable reason.
   * @param message Explanation safe to show to the user.
   * @param issues Field-level problems, if any.
   */
  constructor(code: PolicyErrorCode, message: string, issues: PolicyIssue[] = []) {
    super(message);
    this.name = "PolicyError";
    this.code = code;
    this.issues = issues;
  }
}
