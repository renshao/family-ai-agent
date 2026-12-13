/**
 * Approval routes, mounted at `/api/approvals`:
 * - `GET /` (any member): parents get the family's requests, teens and kids
 *   only their own. Optional `?status=pending|approved|denied`.
 * - `POST /` (teens and kids): ask for extra time/turns or a new handle, for
 *   themselves only. Parents are pushed a notification.
 * - `POST /:id/decision` (admin parents): approve or deny. Approving carries
 *   the request out atomically; if that fails, nothing changes and the
 *   handler's message comes back as 409 `action_failed`.
 *
 * Family scoping: every lookup uses the signed-in member's family, so an id
 * from another family is "not found".
 */
import {
  ApprovalListQuery,
  CreateApprovalRequest,
  DecideApprovalRequest,
  type ApprovalListResponse,
} from "@family-ai/shared";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { ChatServices } from "../chat/services.ts";
import type { Database } from "../db/client.ts";
import type { PushSend } from "../push/web-push.ts";
import type { ApprovalHandlers } from "../approvals/handlers.ts";
import { notifyParentsOfRequest, notifyRequesterOfDecision } from "../approvals/notify.ts";
import { ApprovalError, decideApproval, listApprovals, requestForSelf, toApprovalView } from "../approvals/service.ts";
import { requireAdmin, requireMember, type AppEnv } from "./context.ts";

/** HTTP status for each approvals error code. */
const STATUS_BY_CODE = {
  invalid_payload: 400,
  member_not_found: 404,
  forbidden: 403,
  already_pending: 409,
  handle_taken: 409,
  not_found: 404,
  already_decided: 409,
  action_failed: 409,
} as const;

/** Route ids must be UUIDs; anything else is "not found" and never reaches Postgres. */
const ApprovalId = z.uuid();

/** Turns an ApprovalError into its HTTP response; rethrows anything else. */
function approvalErrorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof ApprovalError) {
    return c.json({ error: error.code, message: error.message }, STATUS_BY_CODE[error.code]);
  }
  throw error;
}

/** Dependencies of the approval routes. */
export type ApprovalRouteDeps = {
  /** Database handle. */
  db: Database;
  /** better-auth, for sessions. */
  auth: Auth;
  /** Chat services, for posting decision notices in the requester's agent DM. */
  chat: ChatServices;
  /** Web push for new-request notifications to parents, or null when push is off. */
  pushSend: PushSend | null;
  /** Handler per kind (built-ins merged with injected ones like `calendar_event`). */
  handlers: ApprovalHandlers;
};

/** Builds the approval routes. */
export function approvalRoutes(deps: ApprovalRouteDeps) {
  const { db, auth } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireMember(auth, db));

  app.get("/", async (c) => {
    const query = ApprovalListQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_request", issues: query.error.issues }, 400);
    const member = c.get("member");
    const rows = await listApprovals(db, {
      familyId: member.familyId,
      viewer: { id: member.id, role: member.role },
      status: query.data.status,
    });
    const body: ApprovalListResponse = { approvals: rows.map(toApprovalView) };
    return c.json(body);
  });

  app.post("/", async (c) => {
    const parsed = CreateApprovalRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const member = c.get("member");
    try {
      // Always for the caller: there is no way to name anyone else.
      const row = await requestForSelf(db, {
        familyId: member.familyId,
        member: { id: member.id, role: member.role },
        kind: parsed.data.kind,
        payload: parsed.data.payload,
      });
      // Best effort, after commit: a push failure never fails the request.
      void notifyParentsOfRequest(db, deps.pushSend, row).catch((error: unknown) =>
        console.error("[approvals] could not notify parents", error),
      );
      return c.json(toApprovalView(row), 201);
    } catch (error) {
      return approvalErrorResponse(c, error);
    }
  });

  app.post("/:id/decision", requireAdmin, async (c) => {
    const id = c.req.param("id");
    if (!ApprovalId.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const parsed = DecideApprovalRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const member = c.get("member");
    try {
      const row = await decideApproval(db, {
        familyId: member.familyId,
        approvalId: id,
        decidedBy: member.id,
        decision: parsed.data.decision,
        handlers: deps.handlers,
      });
      // Tell the requester in their agent chat; awaited so the response
      // reflects a delivered notice in tests, but failures are only logged.
      await notifyRequesterOfDecision(deps.chat, row).catch((error: unknown) =>
        console.error("[approvals] could not notify the requester", error),
      );
      return c.json(toApprovalView(row));
    } catch (error) {
      return approvalErrorResponse(c, error);
    }
  });

  return app;
}
