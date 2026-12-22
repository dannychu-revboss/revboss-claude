// Uploads, the extraction worker, job status and the Inbox of suggestions to review.
import { createHash } from 'node:crypto';
import { asAdmin, asUser, type Db } from '../db/pool.ts';
import { now as clock, providerMode } from '../db/config.ts';
import { conflict, invalid, notFound } from './errors.ts';
import * as S from './schemas.ts';
import { audit, idempotent, repeatsVerbatim, requireClient, requireEdit, run, storeSource,
         type Client, type Ctx } from './core.ts';
import { detectType, parseFile } from './parse.ts';
import { enqueue, enqueueExtraction, JobError, PROMPT_VERSION, registerHandler, type Job } from './jobs.ts';
import { actualUsd, estimateUsd, fixtureExtract, liveConfigured, liveExtract, liveModel,
         type ExtractionInput, type ExtractorOutput } from '../providers/extractor.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------ uploads
export async function uploadSource(ctx: Ctx, clientId: string, body: unknown, idemKey: string | undefined) {
  const input = S.parse(S.UploadInput, body);
  const bytes = Buffer.from(input.file.content_base64, 'base64');
  const type = detectType(input.file.name, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const { file, ...meta } = input;
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    return idempotent(db, client, 'upload_source', idemKey, { ...meta, sha }, async () => {
      // The same file again is the same job: one parse, one set of suggestions.
      const { rows: [prior] } = await db.query(
        `select j.id, j.status from ib.jobs j where j.collection_id = $1 and j.dedupe_key = $2`, [client.collection_id, `ingest:${sha}`]);
      if (prior) return { job_id: prior.id, status: prior.status, duplicate: true };
      const { rows: [up] } = await db.query(
        `insert into ib.uploads (collection_id, filename, file_type, size_bytes, sha256, bytes, created_by)
         values ($1,$2,$3,$4,$5,$6,auth.uid()) returning id`, [client.collection_id, file.name, type, bytes.length, sha, bytes]);
      const job = await enqueue(db, ctx, client, 'ingest_file', `ingest:${sha}`, { upload_id: up.id, meta, extract: meta.extract ?? true });
      await audit(db, ctx, client.collection_id, 'upload_received', 'upload', up.id, { file_type: type, size: bytes.length });
      return { job_id: job.id, status: job.status, duplicate: false };
    });
  });
}

// ------------------------------------------------------------------ jobs
export async function getJob(ctx: Ctx, clientId: string, jobId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    if (!UUID.test(jobId)) throw notFound();
    const { rows: [j] } = await db.query(
      `select id, kind, status, attempt, max_attempts, progress, result, error, error_kind, source_id, run_after, created_at, finished_at
         from ib.jobs where id = $1 and collection_id = $2`, [jobId, client.collection_id]);
    if (!j) throw notFound();
    return { ...j, can_retry: j.status === 'failed' && ['transient', 'blocked'].includes(j.error_kind) };
  });
}

export async function listJobs(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select j.id, j.kind, j.status, j.attempt, j.max_attempts, j.error, j.error_kind, j.result, j.created_at, j.finished_at, j.run_after,
              coalesce(s.title, u.filename) as subject
         from ib.jobs j left join ib.sources s on s.id = j.source_id
         left join ib.uploads u on u.id::text = j.input->>'upload_id'
        where j.collection_id = $1 order by j.created_at desc limit 50`, [client.collection_id]);
    return rows;
  });
}

export async function retryJob(ctx: Ctx, clientId: string, jobId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    if (!UUID.test(jobId)) throw notFound();
    const { rows: [j] } = await db.query(
      `update ib.jobs set status = 'queued', attempt = 0, run_after = now(), error = null, error_kind = null, finished_at = null, updated_at = now()
        where id = $1 and collection_id = $2 and status = 'failed' and error_kind in ('transient', 'blocked')
        returning id, status`, [jobId, client.collection_id]);
    // Permanent failures (a refusal, a file with no text) would fail the same way again.
    if (!j) throw invalid('Only failed jobs can be retried. A refused or unreadable source needs a new upload or manual review.');
    await audit(db, ctx, client.collection_id, 'job_retried', 'job', jobId);
    return j;
  });
}

// Queue suggestions for an existing source (for example after its rights were confirmed).
export async function requestExtraction(ctx: Ctx, clientId: string, sourceId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    if (!UUID.test(sourceId)) throw notFound();
    const { rows: [v] } = await db.query(
      `select v.id, s.revoked_at from ib.source_versions v join ib.sources s on s.id = v.source_id
        where s.id = $1 and s.collection_id = $2 order by v.version desc limit 1`, [sourceId, client.collection_id]);
    if (!v) throw notFound();
    if (v.revoked_at) throw conflict('source_revoked', 'This source was revoked; nothing can be extracted from it');
    const job = await enqueueExtraction(db, ctx, client, sourceId, v.id);
    return { job_id: job.id, status: job.status, deduplicated: job.deduplicated };
  });
}

// ------------------------------------------------------------------ inbox
export async function inbox(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows: ideas } = await db.query(
      `select i.id, i.title, i.claim, i.claim_kind, i.reader, i.reader_decision, i.takeaway, i.rationale, i.evidence_gap,
              i.interview_question, i.next_action, i.state, i.state_reason, i.origin, i.revision, i.pillar, i.created_at,
              s.id as source_id, s.title as source_title, x.model, x.prompt_version,
              coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'label', p.label, 'locator', p.locator, 'speaker', p.speaker,
                         'attribution', e.attribution, 'support', e.support, 'checked', e.reviewer_id is not null) order by p.seq)
                  from ib.idea_evidence e join ib.passages p on p.id = e.passage_id where e.idea_id = i.id), '[]') as evidence
         from ib.ideas i
         left join ib.extractions x on x.id = i.extraction_id
         left join ib.sources s on s.id = x.source_id
        where i.collection_id = $1 and i.origin in ('extraction', 'import') and i.state in ('candidate', 'held') and i.revision = 1
        order by i.created_at desc limit 100`, [client.collection_id]);
    const { rows: jobs } = await db.query(
      `select id, kind, status, error, error_kind, attempt, max_attempts, created_at from ib.jobs
        where collection_id = $1 and (status in ('queued', 'running') or created_at > least($2::timestamptz, now()) - interval '14 days')
        order by created_at desc limit 20`, [client.collection_id, ctx.now]);
    return { suggestions: ideas, jobs, provider_mode: providerMode() };
  });
}

// ------------------------------------------------------------------ worker: ingest a file
registerHandler('ingest_file', async (job: Job) => {
  const ctx: Ctx = { userId: job.created_by, now: clock() };
  return asUser(job.created_by, async (db) => {
    const client = await clientForCollection(db, job.collection_id);
    const { rows: [up] } = await db.query('select id, filename, file_type, bytes, purged_at from ib.uploads where id = $1 and collection_id = $2',
      [job.input.upload_id, job.collection_id]);
    if (!up || !up.bytes) throw new JobError('blocked', 'The upload is no longer available');
    let parsed;
    try { parsed = await parseFile(up.file_type, up.bytes, job.input.meta.default_use ?? 'unknown'); }
    catch (e) { throw new JobError('permanent', (e as Error).message || 'The file could not be read'); }
    if (!parsed.passages.length) {
      throw new JobError('permanent', parsed.needs_ocr_pages.length
        ? `No readable text: ${parsed.needs_ocr_pages.length} page(s) look like scans and need OCR. Upload a text version instead.`
        : 'The file has no readable text');
    }
    const { default_use: _d, extract: _e, ...meta } = job.input.meta;
    const stored = await storeSource(db, ctx, client, meta, parsed.passages, { objectKey: `upload:${up.id}` });
    if (parsed.needs_ocr_pages.length && stored.created) {
      await db.query(`update ib.sources set processing_state = 'needs_ocr' where id = $1`, [stored.source_id]);
    }
    await db.query('update ib.jobs set source_id = $2 where id = $1', [job.id, stored.source_id]);
    const next = job.input.extract && stored.source_version_id
      ? await enqueueExtraction(db, ctx, client, stored.source_id, stored.source_version_id) : null;
    return { source_id: stored.source_id, status: stored.status, version: stored.version ?? null,
             passages: parsed.passages.length, pages: parsed.pages ?? null, needs_ocr_pages: parsed.needs_ocr_pages,
             review_needed: stored.review_needed ?? [], extract_job_id: next?.id ?? null };
  });
});

async function clientForCollection(db: Db, collectionId: string): Promise<Client> {
  const { rows: [c] } = await db.query(
    `select c.id, c.name, c.slug, c.time_zone, col.id as collection_id from ib.clients c join ib.collections col on col.client_id = c.id
      where col.id = $1`, [collectionId]);
  // Membership removed since the job was queued: the work stops here.
  if (!c) throw new JobError('blocked', 'You no longer have access to this client');
  const { rows: [{ ok }] } = await db.query('select ib_private.can_edit($1) as ok', [collectionId]);
  if (!ok) throw new JobError('blocked', 'You no longer have access to this client');
  return c;
}

// ------------------------------------------------------------------ worker: extract suggestions
type Prepared = {
  skip?: { reason: string };
  input?: ExtractionInput;
  aliases?: Record<string, { id: string; speaker: string | null; allowed_use: string; text: string; may_quote: boolean | null }>;
  authorId?: string | null;
  sourceVersionId?: string;
};

const extractors = { fixture: fixtureExtract, live: liveExtract };
export const setExtractorForTests = (mode: 'fixture' | 'live', fn: (i: ExtractionInput) => Promise<ExtractorOutput>) => { extractors[mode] = fn; };

registerHandler('extract', async (job: Job) => {
  const live = providerMode() === 'live';
  if (live && !liveConfigured()) throw new JobError('blocked', 'Live extraction is not configured. Nothing was sent.');

  // 1. Read, as the requesting user, only what may be sent.
  const prep: Prepared = await asUser(job.created_by, async (db) => {
    await clientForCollection(db, job.collection_id);
    const { rows: [src] } = await db.query(
      `select s.*, v.id as version_id, v.version from ib.sources s join ib.source_versions v on v.source_id = s.id
        where s.id = $1 and v.id = $2 and s.collection_id = $3 and s.revoked_at is null`, [job.input.source_id, job.input.source_version_id, job.collection_id]);
    if (!src) throw new JobError('blocked', 'The source was revoked or is no longer available');
    if (live && src.may_process_externally !== true) {
      throw new JobError('blocked', 'This source is not cleared for processing by an outside provider. Confirm the right or extract ideas by hand.');
    }
    if (src.embargo_until && new Date(src.embargo_until) > clock()) throw new JobError('blocked', 'The source is under embargo');
    // Off-record and unknown-rights passages never leave the database.
    const { rows: passages } = await db.query(
      `select id, seq, speaker, locator, allowed_use, text from ib.passages
        where source_version_id = $1 and allowed_use in ('quote', 'paraphrase', 'internal') and text is not null order by seq`, [src.version_id]);
    if (!passages.length) return { skip: { reason: 'No passages in this source are cleared for extraction' } };
    const { rows: authors } = await db.query(
      `select a.id, a.name, a.speaker_key, (select to_jsonb(b) from ib.brief_versions b where b.author_id = a.id and b.is_active) as brief
         from ib.authors a where a.collection_id = $1 and a.active`, [job.collection_id]);
    const speakers = [...new Set(passages.map((p) => p.speaker).filter(Boolean))] as string[];
    const author = authors.find((a) => a.speaker_key && speakers.includes(a.speaker_key)) ?? null;
    const b = author?.brief;
    const aliases: Prepared['aliases'] = {};
    for (const p of passages) aliases[`p${p.seq}`] = { id: p.id, speaker: p.speaker, allowed_use: p.allowed_use, text: p.text, may_quote: src.may_quote };
    return {
      authorId: author?.id ?? null, sourceVersionId: src.version_id, aliases,
      input: {
        brief: b ? { reader_segments: b.reader_segments, buyer_decisions: b.buyer_decisions, positioning: b.positioning, pillars: b.pillars, exclusions: b.exclusions } : null,
        author: author ? { name: author.name, speaker_key: author.speaker_key } : null,
        known_speakers: speakers,
        passages: passages.map((p) => ({ id: `p${p.seq}`, speaker: p.speaker, locator: p.locator,
          text: p.allowed_use === 'internal' ? `[context only, not evidence] ${p.text}` : p.text })),
        count: Math.min(Math.max(job.input.count ?? 5, 1), 10),
        attempt: job.attempt,
      },
    };
  });
  if (prep.skip) return { ideas_created: 0, note: prep.skip.reason };
  const input = prep.input!;
  const inputHash = createHash('sha256').update(JSON.stringify({ ...input, attempt: 0 })).digest('hex');

  // 2. Budget (live only): reserve the upper-bound estimate before the call.
  let reservation: string | null = null;
  if (live) reservation = await reserveBudget(job, JSON.stringify(input).length);

  let out: ExtractorOutput;
  try {
    out = await extractors[live ? 'live' : 'fixture'](input);
  } catch (e) {
    if (reservation) await settle(reservation, null);
    throw e;
  }
  if (reservation) await settle(reservation, out);

  // 3. Validate and commit, rechecking access, revocation and the job's lease first.
  return asUser(job.created_by, async (db) => {
    const client = await clientForCollection(db, job.collection_id);
    const { rows: [still] } = await db.query(
      `select s.id from ib.sources s where s.id = $1 and s.collection_id = $2 and s.revoked_at is null
          and (select max(version) from ib.source_versions where source_id = s.id) =
              (select version from ib.source_versions where id = $3)`,
      [job.input.source_id, job.collection_id, prep.sourceVersionId]);
    if (!still) throw new JobError('blocked', 'The source was revoked or replaced while suggestions were being made. Nothing was saved.');
    const { rows: [mine] } = await db.query(`select status, attempt from ib.jobs where id = $1`, [job.id]);
    if (mine?.status !== 'running' || mine.attempt !== job.attempt) throw new JobError('blocked', 'This job was cancelled. Nothing was saved.');

    const { rows: [x] } = await db.query(
      `insert into ib.extractions (collection_id, job_id, source_id, source_version_id, provider_mode, model, prompt_version, input_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (collection_id, source_version_id, prompt_version) do nothing returning id`,
      [job.collection_id, job.id, job.input.source_id, prep.sourceVersionId, live ? 'live' : 'fixture', out.model, PROMPT_VERSION, inputHash]);
    if (!x) return { ideas_created: 0, note: 'These suggestions were already saved' };

    const { accepted, rejected } = validate(out, prep.aliases!, input.count);
    const created: string[] = [];
    for (const a of accepted) {
      const { rows: [idea] } = await db.query(
        `insert into ib.ideas (collection_id, title, claim, claim_kind, reader, reader_decision, takeaway, angle, pillar, rationale,
           evidence_gap, interview_question, author_id, origin, extraction_id, state, state_reason, next_action, created_by, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'extraction',$14,$15,$16,$17,auth.uid(),auth.uid()) returning id, revision`,
        [job.collection_id, a.idea.title.slice(0, 300), a.idea.claim, a.idea.claim_kind, a.idea.reader, a.idea.decision, a.idea.takeaway,
         a.idea.angle, a.idea.pillar.slice(0, 100), a.idea.why_it_matters, a.idea.gap, a.idea.interview_question, prep.authorId,
         x.id, a.problems.length ? 'held' : 'candidate', a.problems.length ? a.problems.join(' ') : null,
         a.problems.length ? 'Fix the flagged evidence before review' : (a.idea.gap ? 'Check the evidence; ask the interview question to close the gap'
                                                                                    : 'Check the evidence, then mark ready')]);
      for (const ev of a.evidence) {
        await db.query(
          `insert into ib.idea_evidence (collection_id, idea_id, passage_id, claim, excerpt, attribution, support, added_in_revision, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,auth.uid()) on conflict do nothing`,
          [job.collection_id, idea.id, ev.passage_id, a.idea.claim.slice(0, 1000), ev.excerpt, ev.attribution, ev.support, idea.revision]);
      }
      created.push(idea.id);
    }
    await db.query('update ib.extractions set ideas_created = $2, rejected = $3 where id = $1', [x.id, created.length, JSON.stringify(rejected)]);
    await audit(db, { userId: job.created_by, now: clock() }, client.collection_id, 'extraction_saved', 'source', job.input.source_id,
      { extraction_id: x.id, ideas: created.length, rejected: rejected.length, provider_mode: live ? 'live' : 'fixture' });
    return { ideas_created: created.length, idea_ids: created, rejected, extraction_id: x.id, model: out.model };
  });
});

// Server-side checks on an extractor response. Only ids we sent, exact excerpts, real speakers.
export function validate(out: ExtractorOutput, aliases: NonNullable<Prepared['aliases']>, count: number) {
  const accepted: { idea: ExtractorOutput['result']['ideas'][number]; problems: string[];
                    evidence: { passage_id: string; excerpt: string; attribution: string | null; support: string }[] }[] = [];
  const rejected: { index: number; reason: string; passage?: string }[] = [];
  const seen = new Set<string>();
  out.result.ideas.forEach((idea, index) => {
    const key = norm(idea.title).toLowerCase();
    if (!key || seen.has(key)) { rejected.push({ index, reason: 'duplicate or empty title' }); return; }
    const problems: string[] = [];
    const evidence: (typeof accepted)[number]['evidence'] = [];
    for (const ev of idea.evidence) {
      const p = aliases[ev.passage_id];
      if (!p) { rejected.push({ index, reason: 'unknown or withheld passage id', passage: ev.passage_id.slice(0, 20) }); continue; }
      if (p.allowed_use === 'internal') { rejected.push({ index, reason: 'internal context cannot support a claim', passage: ev.passage_id }); continue; }
      if (!norm(ev.excerpt) || !norm(p.text).includes(norm(ev.excerpt))) {
        rejected.push({ index, reason: 'excerpt is not an exact span of the passage', passage: ev.passage_id }); continue;
      }
      if (evidence.some((e) => e.passage_id === p.id)) continue;
      if (ev.speaker_id !== p.speaker) {
        problems.push(p.speaker
          ? `Speaker check: ${ev.passage_id} was attributed to ${ev.speaker_id ?? 'nobody'}, but the source says ${p.speaker}.`
          : `Speaker check: ${ev.passage_id} has no confirmed speaker.`);
      }
      evidence.push({ passage_id: p.id, excerpt: norm(ev.excerpt), attribution: p.speaker, support: ev.support });
      if (!(p.allowed_use === 'quote' && p.may_quote === true) && repeatsVerbatim(idea.claim, p.text)) {
        problems.push(`The claim repeats ${ev.passage_id} word for word, and that passage may not be quoted. Rewrite it.`);
      }
    }
    if (!evidence.some((e) => ['supported', 'qualify'].includes(e.support))) {
      rejected.push({ index, reason: 'no valid supporting evidence' });
      return;
    }
    seen.add(key);
    accepted.push({ idea, problems: [...new Set(problems)], evidence });
  });
  return { accepted: accepted.slice(0, count), rejected };
}

// ------------------------------------------------------------------ budget ledger
const monthlyBudget = () => Number(process.env.CLIENT_MONTHLY_PROVIDER_BUDGET_USD ?? '0');

async function reserveBudget(job: Job, inputChars: number) {
  const budget = monthlyBudget();
  if (!(budget > 0)) throw new JobError('blocked', 'No provider budget is set for this client, so no paid call was made.');
  const model = liveModel();
  const est = estimateUsd(inputChars);
  if (est === null) throw new JobError('blocked', `No price is configured for ${model}, so no paid call was made.`);
  return asAdmin(async (db) => {
    await db.query('begin');
    try {
      await db.query('select pg_advisory_xact_lock(hashtext($1))', [`budget:${job.collection_id}`]);
      const { rows: [{ spent }] } = await db.query(
        `select coalesce(sum(coalesce(actual_usd, estimated_usd)), 0)::float as spent from ib.provider_usage
          where collection_id = $1 and status in ('reserved', 'settled') and created_at >= date_trunc('month', now())`, [job.collection_id]);
      if (spent + est > budget) throw new JobError('blocked', 'This client has used its provider budget for the month. Nothing was sent.');
      const { rows: [r] } = await db.query(
        `insert into ib.provider_usage (collection_id, job_id, provider, model, operation, status, estimated_usd)
         values ($1,$2,'anthropic',$3,'extract','reserved',$4) returning id`, [job.collection_id, job.id, model, est]);
      await db.query('commit');
      return r.id as string;
    } catch (e) { await db.query('rollback'); throw e; }
  });
}

async function settle(id: string, out: ExtractorOutput | null) {
  await asAdmin((db) => out?.usage
    ? db.query(`update ib.provider_usage set status = 'settled', actual_usd = $2, input_tokens = $3, output_tokens = $4 where id = $1`,
        [id, actualUsd(out.usage), out.usage.input_tokens, out.usage.output_tokens])
    // A failed call may still have been charged: keep the estimate reserved for reconciliation.
    : db.query(`update ib.provider_usage set status = 'settled' where id = $1`, [id]));
}

