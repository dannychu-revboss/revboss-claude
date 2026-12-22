// Background jobs in Postgres. A job is claimed atomically with an expiring lease, retried with
// backoff and jitter up to max_attempts on transient failures, and run as the user who queued it
// so row-level security applies to the work itself. The admin connection is used only to claim,
// heartbeat and finish jobs, never to read client content.
import { randomUUID } from 'node:crypto';
import { asAdmin, type Db } from '../db/pool.ts';
import type { Client, Ctx } from './core.ts';

export const PROMPT_VERSION = 'extract-v1';
const LEASE_SECONDS = 120;
const WORKER_ID = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;

export type Job = {
  id: string; collection_id: string; kind: 'ingest_file' | 'extract'; input: any; status: string; attempt: number;
  max_attempts: number; created_by: string; source_id: string | null; lease_until: Date | null;
};

// Errors a job handler throws to control retries. Anything else counts as transient.
export class JobError extends Error {
  constructor(public kind: 'transient' | 'permanent' | 'blocked', message: string, public retryAfterSeconds?: number) { super(message); }
}

// Queue timing (run_after, leases, backoff) always uses real time, even when the app clock is frozen.
export async function enqueue(db: Db, _ctx: Ctx, client: Client, kind: Job['kind'], dedupeKey: string, input: unknown,
                              sourceId: string | null = null) {
  const { rows: [job] } = await db.query(
    `insert into ib.jobs (collection_id, kind, dedupe_key, input, source_id, created_by, run_after)
     values ($1,$2,$3,$4,$5,auth.uid(),clock_timestamp())
     on conflict (collection_id, dedupe_key) do nothing returning id, status`,
    [client.collection_id, kind, dedupeKey, JSON.stringify(input), sourceId]);
  if (job) return { ...job, deduplicated: false };
  const { rows: [prior] } = await db.query('select id, status from ib.jobs where collection_id = $1 and dedupe_key = $2',
    [client.collection_id, dedupeKey]);
  return { ...prior, deduplicated: true };
}

export function enqueueExtraction(db: Db, ctx: Ctx, client: Client, sourceId: string, sourceVersionId: string, count = 5) {
  return enqueue(db, ctx, client, 'extract', `extract:${sourceVersionId}:${PROMPT_VERSION}`,
    { source_id: sourceId, source_version_id: sourceVersionId, count, prompt_version: PROMPT_VERSION }, sourceId);
}

// Claim the next runnable job: queued and due, or running with an expired lease (a crashed
// worker). skip locked lets several workers share the queue without double-claiming.
export async function claimNext(now = new Date()): Promise<Job | null> {
  return asAdmin(async (db) => {
    const { rows: [job] } = await db.query(
      `update ib.jobs set status = 'running', attempt = attempt + 1, lease_owner = $1,
              lease_until = $2::timestamptz + make_interval(secs => $3), updated_at = $2
        where id = (select id from ib.jobs
                     where (status = 'queued' and run_after <= $2) or (status = 'running' and lease_until < $2)
                     order by run_after, created_at limit 1 for update skip locked)
        returning *`, [WORKER_ID, now, LEASE_SECONDS]);
    return job ?? null;
  });
}

export async function heartbeat(jobId: string, progress: Record<string, unknown>) {
  await asAdmin((db) => db.query(
    `update ib.jobs set lease_until = now() + make_interval(secs => $3), progress = progress || $2::jsonb, updated_at = now()
      where id = $1 and status = 'running' and lease_owner = $4`, [jobId, JSON.stringify(progress), LEASE_SECONDS, WORKER_ID]));
}

// Finish only if this worker still holds the job: a revoked source cancels the job, and the
// late result must not overwrite that.
export async function finish(job: Job, result: unknown) {
  return asAdmin(async (db) => (await db.query(
    `update ib.jobs set status = 'succeeded', result = $2, finished_at = now(), lease_owner = null, lease_until = null,
            error = null, error_kind = null, updated_at = now()
      where id = $1 and status = 'running' and lease_owner = $3 and attempt = $4`,
    [job.id, JSON.stringify(result), WORKER_ID, job.attempt])).rowCount === 1);
}

export async function fail(job: Job, e: unknown, now = new Date()) {
  const err = e instanceof JobError ? e : new JobError('transient', 'The job stopped unexpectedly');
  const retry = err.kind === 'transient' && job.attempt < job.max_attempts;
  // Exponential backoff with jitter, never earlier than the provider's Retry-After.
  const backoff = Math.max(err.retryAfterSeconds ?? 0, 2 ** job.attempt * 5 + Math.floor(Math.random() * 5));
  await asAdmin((db) => db.query(
    `update ib.jobs set status = $2, error = $3, error_kind = $4, run_after = $5::timestamptz + make_interval(secs => $6),
            finished_at = case when $2 = 'failed' then now() end, lease_owner = null, lease_until = null, updated_at = now()
      where id = $1 and status = 'running' and lease_owner = $7 and attempt = $8`,
    [job.id, retry ? 'queued' : 'failed', err.message.slice(0, 500), err.kind, now, retry ? backoff : 0, WORKER_ID, job.attempt]));
  return retry;
}

type Handler = (job: Job) => Promise<unknown>;
const handlers: Partial<Record<Job['kind'], Handler>> = {};
export const registerHandler = (kind: Job['kind'], h: Handler) => { handlers[kind] = h; };

export async function runOne(now = new Date()): Promise<{ id: string; status: string } | null> {
  const job = await claimNext(now);
  if (!job) return null;
  try {
    const h = handlers[job.kind];
    if (!h) throw new JobError('permanent', `No handler for ${job.kind}`);
    const result = await h(job);
    // false: the job was cancelled or re-claimed after a lease expiry while this run was busy.
    return { id: job.id, status: (await finish(job, result)) ? 'succeeded' : 'superseded' };
  } catch (e) {
    if (!(e instanceof JobError) && (process.env.NODE_ENV !== 'test' || process.env.IB_DEBUG_JOBS)) console.error('job failed', job.id, (e as Error).name, process.env.IB_DEBUG_JOBS ? e : '');
    const retried = await fail(job, e, now);
    return { id: job.id, status: retried ? 'queued' : 'failed' };
  }
}

// Run every job that is due. Without `at`, "due" is re-read each step so jobs queued by earlier
// jobs (ingest → extract) run in the same pass. Tests pass `at` to step past backoff or leases.
export async function drain(at?: Date, max = 50) {
  const done = [];
  for (let i = 0; i < max; i++) {
    const r = await runOne(at ?? new Date());
    if (!r) break;
    done.push(r);
  }
  return done;
}

// In the dev server, process queued jobs right after a write request commits (JOBS_INLINE=0
// turns this off and leaves them for `npm run worker`). Nothing here runs on a schedule.
let draining = false;
export function kickWorker() {
  if (process.env.NODE_ENV === 'test' || process.env.JOBS_INLINE === '0' || !process.env.IB_SERVER) return;
  setTimeout(async () => {
    if (draining) return;
    draining = true;
    try { await drain(); } finally { draining = false; }
  }, 50);
}
