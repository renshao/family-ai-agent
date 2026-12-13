/**
 * Background jobs on pg-boss, stored in Postgres (no Redis, PLAN.md §3).
 *
 * Jobs are for work that must not slow down a chat request and may be
 * retried: rolling conversation summaries, and the weekly parent digests.
 * Each job type is a named queue with a typed payload and one handler.
 */
import { PgBoss } from "pg-boss";

/** Queue that refreshes a conversation's rolling summary. */
export const SUMMARIZE_QUEUE = "summarize-conversation";

/** Payload of a {@link SUMMARIZE_QUEUE} job. */
export type SummarizeJob = {
  /** Family that owns the conversation (summaries are family-scoped like everything else). */
  familyId: string;
  /** Conversation to summarize. */
  conversationId: string;
};

/** Queue for the weekly parent digests (`digests/weekly.ts`). */
export const WEEKLY_DIGEST_QUEUE = "weekly-digests";

/**
 * When the weekly digest job runs: every hour, on the hour. Families live in
 * different time zones, so the job itself decides, per family, whether a
 * week is due (Monday 08:00 local); building is idempotent, so running
 * hourly costs a few queries and catches up after downtime.
 */
export const WEEKLY_DIGEST_CRON = "0 * * * *";

/** Handlers for each queue, supplied by the server at startup. */
export type JobHandlers = {
  /** Refreshes one conversation's summary if enough new messages have arrived. */
  summarize(job: SummarizeJob): Promise<void>;
  /**
   * Builds and delivers any due weekly digests for every family. Optional:
   * without it the weekly schedule is not registered.
   */
  weeklyDigest?(): Promise<void>;
};

/** Enqueues background work. Tests use a fake that records or runs jobs inline. */
export type JobQueue = {
  /**
   * Asks for a conversation's summary to be refreshed. Cheap to call after
   * every agent turn: requests for the same conversation are collapsed.
   */
  requestSummary(job: SummarizeJob): Promise<void>;
};

/** A started pg-boss instance plus the {@link JobQueue} that sends to it. */
export type RunningJobs = JobQueue & {
  /** Stops workers, waiting for in-flight jobs. Call on shutdown. */
  stop(): Promise<void>;
};

/** How many times a failed summary job is retried before it's dropped (it'll be requested again after the next turn). */
const SUMMARY_RETRY_LIMIT = 2;

/**
 * Starts pg-boss (creating its `pgboss` schema on first run), creates the
 * queues and registers the handlers.
 *
 * @param databaseUrl Same Postgres as the app.
 * @param handlers What to do for each job.
 * @throws If Postgres is unreachable; startup should fail loudly then.
 */
export async function startJobs(databaseUrl: string, handlers: JobHandlers): Promise<RunningJobs> {
  const boss = new PgBoss(databaseUrl);
  // pg-boss emits errors from its background maintenance; log them rather
  // than crashing the chat server.
  boss.on("error", (error) => console.error("[jobs]", error));
  await boss.start();

  // `stately`: at most one queued and one active job per singletonKey, so a
  // busy conversation never piles up duplicate summary jobs.
  await boss.createQueue(SUMMARIZE_QUEUE, { policy: "stately", retryLimit: SUMMARY_RETRY_LIMIT });
  await boss.work<SummarizeJob>(SUMMARIZE_QUEUE, async (jobs) => {
    for (const job of jobs) await handlers.summarize(job.data);
  });

  // Weekly digests: a cron schedule (stored by pg-boss, so several servers
  // still run it once per tick) feeding an `exclusive` queue: at most one
  // job queued or running, so a slow run never overlaps the next tick.
  const weeklyDigest = handlers.weeklyDigest;
  if (weeklyDigest) {
    await boss.createQueue(WEEKLY_DIGEST_QUEUE, { policy: "exclusive" });
    await boss.schedule(WEEKLY_DIGEST_QUEUE, WEEKLY_DIGEST_CRON);
    await boss.work(WEEKLY_DIGEST_QUEUE, async () => {
      await weeklyDigest();
    });
  }

  return {
    async requestSummary(job) {
      await boss.send(SUMMARIZE_QUEUE, job, { singletonKey: job.conversationId });
    },
    async stop() {
      await boss.stop({ graceful: true });
    },
  };
}
