// Service layer shared by the HTTP API (and any future CLI or MCP interface). Every function
// takes the caller's identity, runs inside asUser() so row-level security applies, and checks
// client scope again in SQL. Inaccessible ids come back as opaque 404s.
import { createHash } from 'node:crypto';
import { asUser, type Db } from '../db/pool.ts';
import { AppError, conflict, fromDb, invalid, notFound } from './errors.ts';
import * as S from './schemas.ts';
import { enqueueExtraction } from './jobs.ts';

export type Ctx = { userId: string; now: Date };
export type Client = { id: string; name: string; slug: string; time_zone: string; collection_id: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function run<T>(ctx: Ctx, fn: (db: Db) => Promise<T>): Promise<T> {
  try { return await asUser(ctx.userId, fn); } catch (e) { throw fromDb(e); }
}

export async function requireClient(db: Db, clientId: string): Promise<Client> {
  if (!UUID.test(clientId)) throw notFound();
  const { rows } = await db.query(
    `select c.id, c.name, c.slug, c.time_zone, col.id as collection_id
       from ib.clients c join ib.collections col on col.client_id = c.id where c.id = $1`, [clientId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

export async function requireEdit(db: Db, collectionId: string) {
  const { rows } = await db.query('select ib_private.can_edit($1) as ok', [collectionId]);
  if (!rows[0].ok) throw new AppError(403, 'forbidden', 'You can view this client but not edit it');
}

export async function requireIdea(db: Db, client: Client, ideaId: string, { allowShared = false } = {}) {
  if (!UUID.test(ideaId)) throw notFound();
  const { rows } = await db.query(
    `select i.*, col.kind as collection_kind from ib.ideas i join ib.collections col on col.id = i.collection_id
      where i.id = $1 and (i.collection_id = $2 or ($3 and col.kind = 'shared'))`,
    [ideaId, client.collection_id, allowShared]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

export async function audit(db: Db, ctx: Ctx, collectionId: string | null, action: string,
                            entityKind: string | null, entityId: string | null, meta: Record<string, unknown> = {}) {
  await db.query(
    `insert into ib.audit_events (collection_id, actor_id, action, entity_kind, entity_id, meta, at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [collectionId, ctx.userId, action, entityKind, entityId, JSON.stringify(meta), ctx.now]);
}

// True when `a` repeats a run of `n` consecutive words from `source` (or all of a short source).
export function repeatsVerbatim(a: string | null | undefined, source: string | null | undefined, n = 8) {
  if (!a || !source) return false;
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const aw = words(a).join(' ');
  const bw = words(source);
  if (!bw.length) return false;
  if (bw.length <= n) return (' ' + aw + ' ').includes(' ' + bw.join(' ') + ' ');
  for (let i = 0; i + n <= bw.length; i++) {
    if ((' ' + aw + ' ').includes(' ' + bw.slice(i, i + n).join(' ') + ' ')) return true;
  }
  return false;
}

export const canQuote = (p: { allowed_use: string; may_quote: boolean | null }) => p.allowed_use === 'quote' && p.may_quote === true;
export const canUse = (p: { allowed_use: string; may_quote: boolean | null; may_paraphrase: boolean | null }) =>
  canQuote(p) || (['quote', 'paraphrase'].includes(p.allowed_use) && p.may_paraphrase === true);

// ---------------------------------------------------------------------------- session / clients
export async function me(ctx: Ctx) {
  return run(ctx, async (db) => {
    const { rows: [user] } = await db.query('select id, name, email from ib.users where id = auth.uid()');
    if (!user) throw notFound();
    const { rows: clients } = await db.query(
      `select c.id, c.name, c.slug, c.time_zone, m.role
         from ib.clients c join ib.collections col on col.client_id = c.id
         join ib.memberships m on m.collection_id = col.id and m.user_id = auth.uid()
        order by c.name`);
    return { user, clients };
  });
}

export async function clientOverview(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows: [{ role, can_review_restricted }] } = await db.query(
      `select ib_private.member_role($1) as role, ib_private.can_review_restricted($1) as can_review_restricted`, [client.collection_id]);
    const { rows: authors } = await db.query(
      `select a.id, a.name, a.kind, a.speaker_key, a.headline, a.active,
              (select to_jsonb(b) - 'collection_id' from ib.brief_versions b where b.author_id = a.id and b.is_active) as brief
         from ib.authors a where a.collection_id = $1 order by a.name`, [client.collection_id]);
    const { rows: coverage } = await db.query(
      `select w.id, w.channel, w.author_id, w.starts_at, w.ends_at, w.confirmed_at, u.name as confirmed_by, w.note
         from ib.coverage_windows w join ib.users u on u.id = w.confirmed_by
        where w.collection_id = $1 order by w.starts_at`, [client.collection_id]);
    const { rows: counts } = await db.query(
      `select state, count(*)::int as n from ib.ideas where collection_id = $1 group by state`, [client.collection_id]);
    const { rows: shared } = await db.query(`select id, name from ib.collections where kind = 'shared' order by name`);
    const { rows: [{ n: interview }] } = await db.query(
      `select count(*)::int as n from ib.ideas where collection_id = $1 and ask_next_interview and state not in ('archived','rejected','merged')`,
      [client.collection_id]);
    return {
      client: { id: client.id, name: client.name, slug: client.slug, time_zone: client.time_zone },
      role, can_review_restricted, authors, coverage, shared_collections: shared,
      counts: Object.fromEntries(counts.map((r) => [r.state, r.n])), interview_list: interview,
    };
  });
}

// ---------------------------------------------------------------------------- authors and briefs
export async function createAuthor(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.AuthorInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const { rows: [a] } = await db.query(
      `insert into ib.authors (collection_id, name, kind, speaker_key, headline, created_by)
       values ($1, $2, $3, $4, $5, auth.uid()) returning id, name, kind, speaker_key, headline, active`,
      [client.collection_id, input.name, input.kind, input.speaker_key ?? null, input.headline ?? null]);
    await audit(db, ctx, client.collection_id, 'author_created', 'author', a.id);
    return a;
  });
}

export async function createBrief(ctx: Ctx, clientId: string, authorId: string, body: unknown) {
  const b = S.parse(S.BriefInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    if (!UUID.test(authorId)) throw notFound();
    const { rows: [a] } = await db.query('select id from ib.authors where id = $1 and collection_id = $2', [authorId, client.collection_id]);
    if (!a) throw notFound();
    const { rows: [{ next }] } = await db.query(
      'select coalesce(max(revision), 0) + 1 as next from ib.brief_versions where author_id = $1', [authorId]);
    await db.query('update ib.brief_versions set is_active = false where author_id = $1 and is_active', [authorId]);
    const { rows: [brief] } = await db.query(
      `insert into ib.brief_versions (collection_id, author_id, revision, reader_segments, buyer_decisions, positioning,
         pillars, exclusions, approved_sources, goals, effective_date, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::date, ($12::timestamptz at time zone $13)::date),auth.uid())
       returning *`,
      [client.collection_id, authorId, next, b.reader_segments, b.buyer_decisions, b.positioning ?? null, b.pillars,
       b.exclusions, b.approved_sources, b.goals, b.effective_date ?? null, ctx.now, client.time_zone]);
    await audit(db, ctx, client.collection_id, 'brief_versioned', 'author', authorId, { revision: next });
    return brief;
  });
}

// ---------------------------------------------------------------------------- sources and passages
export type PassageIn = { label?: string | null; speaker?: string | null; locator?: string | null; allowed_use: string; text: string };

export function splitPasted(text: string, use: string): PassageIn[] {
  return text.split(/\r?\n\s*\r?\n/).map((b) => b.trim()).filter(Boolean).map((block, i) => {
    let rest = block, locator: string | null = null, speaker: string | null = null;
    const t = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+/.exec(rest);
    if (t) { locator = t[1].length <= 5 ? `00:${t[1].padStart(5, '0')}` : t[1].padStart(8, '0'); rest = rest.slice(t[0].length); }
    const s = /^([A-Za-z][A-Za-z0-9 ._-]{0,39}):\s+/.exec(rest);
    if (s) { speaker = s[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || null; rest = rest.slice(s[0].length); }
    return { label: `p${i + 1}`, speaker, locator, allowed_use: use, text: rest };
  });
}

export type SourceMeta = Omit<S.SourceInputT, 'passages' | 'text' | 'default_use' | 'extract'>;
export type Stored = { source_id: string; source_version_id?: string; version?: number; status: 'created' | 'new_version' | 'duplicate';
  created: boolean; passages?: unknown[]; review_needed?: string[] };

export function contentHash(passages: PassageIn[]) {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(JSON.stringify(passages.map((p) =>
    [p.speaker ?? null, p.locator ?? null, p.allowed_use, norm(p.text)]))).digest('hex');
}

// Store a source (or a new version of one) with its passages. Exact content replays return the
// existing source; a known external id with changed content becomes a new version and lists the
// ideas whose evidence needs another look. Verified evidence is never overwritten.
export async function storeSource(db: Db, ctx: Ctx, client: Client, input: SourceMeta, passages: PassageIn[],
                                  opts: { objectKey?: string } = {}): Promise<Stored> {
  const hash = contentHash(passages);
  const { rows: [same] } = await db.query(
    `select v.source_id, v.id from ib.source_versions v where v.collection_id = $1 and v.content_hash = $2`, [client.collection_id, hash]);
  if (same) return { source_id: same.source_id, source_version_id: same.id, status: 'duplicate', created: false };

  let sourceId: string, version = 1, reviewNeeded: string[] = [];
  const existing = input.external_id
    ? (await db.query('select id from ib.sources where collection_id = $1 and external_id = $2', [client.collection_id, input.external_id])).rows[0]
    : null;
  if (existing) {
    sourceId = existing.id;
    const { rows: [v] } = await db.query('select coalesce(max(version), 0) + 1 as next from ib.source_versions where source_id = $1', [sourceId]);
    version = v.next;
    const { rows } = await db.query(
      `select distinct e.idea_id from ib.idea_evidence e join ib.passages p on p.id = e.passage_id where p.source_id = $1`, [sourceId]);
    reviewNeeded = rows.map((r) => r.idea_id);
  } else {
    const p = input.permissions ?? {};
    const { rows: [s] } = await db.query(
      `insert into ib.sources (collection_id, kind, title, external_id, canonical_url, publisher, published_at, observed_at,
         may_process_externally, may_use_internal_research, may_paraphrase, may_quote, may_name_subject, embargo_until, sensitivity, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,auth.uid()) returning id`,
      [client.collection_id, input.kind, input.title, input.external_id ?? null, input.canonical_url ?? null, input.publisher ?? null,
       input.published_at ?? null, ctx.now, p.may_process_externally ?? null, p.may_use_internal_research ?? null,
       p.may_paraphrase ?? null, p.may_quote ?? null, p.may_name_subject ?? null, input.embargo_until ?? null,
       input.sensitivity ?? 'normal']);
    sourceId = s.id;
  }
  const { rows: [ver] } = await db.query(
    `insert into ib.source_versions (source_id, collection_id, version, content_hash, object_key, created_by)
     values ($1,$2,$3,$4,$5,auth.uid()) returning id`,
    [sourceId, client.collection_id, version, hash, opts.objectKey ?? null]);
  let offset = 0;
  const out = [];
  for (const [i, p] of passages.entries()) {
    const start = offset, end = offset + p.text.length;
    offset = end + 2;
    const offRecord = p.allowed_use === 'off_record';
    const { rows: [row] } = await db.query(
      `insert into ib.passages (collection_id, source_id, source_version_id, seq, label, speaker, locator, char_start, char_end, allowed_use, text)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id, seq, label, speaker, locator, allowed_use`,
      [client.collection_id, sourceId, ver.id, i + 1, p.label ?? `p${i + 1}`, p.speaker ?? null, p.locator ?? null, start, end,
       p.allowed_use, offRecord ? null : p.text]);
    if (offRecord) {
      await db.query('insert into ib.restricted_passages (passage_id, collection_id, text) values ($1,$2,$3)', [row.id, client.collection_id, p.text]);
    }
    out.push(row);
  }
  await audit(db, ctx, client.collection_id, existing ? 'source_versioned' : 'source_created', 'source', sourceId,
    { version, passages: passages.length });
  return { source_id: sourceId, source_version_id: ver.id, version, status: existing ? 'new_version' : 'created', created: true,
           passages: out, review_needed: reviewNeeded };
}

// Run fn once per (client, operation, key). A replay with the same body returns the first
// response; the same key with a different body is a conflict.
export async function idempotent(db: Db, client: Client, operation: string, key: string | undefined, body: unknown,
                                 fn: () => Promise<Record<string, unknown>>) {
  if (!key || key.length > 200) throw invalid('An Idempotency-Key header (up to 200 characters) is required');
  const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  await db.query('select pg_advisory_xact_lock(hashtext($1))', [`${client.collection_id}:${operation}`]);
  const { rows: [prior] } = await db.query(
    `select request_hash, response from ib.idempotency_keys where collection_id = $1 and operation = $2 and key = $3`,
    [client.collection_id, operation, key]);
  if (prior) {
    if (prior.request_hash !== requestHash) throw conflict('idempotency_key_reused', 'That Idempotency-Key was used for a different request');
    return { ...prior.response, replayed: true };
  }
  const response = await fn();
  await db.query(`insert into ib.idempotency_keys (collection_id, operation, key, request_hash, response) values ($1,$2,$3,$4,$5)`,
    [client.collection_id, operation, key, requestHash, JSON.stringify(response)]);
  return response;
}

export async function createSource(ctx: Ctx, clientId: string, body: unknown, idemKey: string | undefined) {
  const input = S.parse(S.SourceInput, body);
  if (!idemKey || idemKey.length > 200) throw invalid('An Idempotency-Key header (up to 200 characters) is required');
  const passages: PassageIn[] = input.passages ?? splitPasted(input.text!, input.default_use ?? 'unknown');
  if (!passages.length) throw invalid('The source has no readable text');
  const { passages: _p, text: _t, default_use: _d, extract, ...meta } = input;
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    return idempotent(db, client, 'create_source', idemKey, input, async () => {
      const stored = await storeSource(db, ctx, client, meta, passages);
      const job = extract && stored.source_version_id
        ? await enqueueExtraction(db, ctx, client, stored.source_id, stored.source_version_id) : null;
      return { ...stored, job_id: job?.id ?? null, job_status: job?.status ?? null };
    });
  });
}

export async function listSources(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select s.id, s.kind, s.title, s.external_id, s.publisher, s.published_at, s.may_paraphrase, s.may_quote,
              s.may_process_externally, s.may_name_subject, s.processing_state, s.created_at,
              (select count(*)::int from ib.passages p where p.source_id = s.id) as passages
         from ib.sources s where s.collection_id = $1 order by s.created_at desc`, [client.collection_id]);
    return rows;
  });
}

export async function getSource(ctx: Ctx, clientId: string, sourceId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    if (!UUID.test(sourceId)) throw notFound();
    const { rows: [s] } = await db.query('select * from ib.sources where id = $1 and collection_id = $2', [sourceId, client.collection_id]);
    if (!s) throw notFound();
    const { rows: passages } = await db.query(
      `select p.id, p.seq, p.label, p.speaker, p.locator, p.allowed_use, p.text, v.version
         from ib.passages p join ib.source_versions v on v.id = p.source_version_id
        where p.source_id = $1 and v.version = (select max(version) from ib.source_versions where source_id = $1)
        order by p.seq`, [sourceId]);
    return { ...s, passages: passages.map((p) => ({ ...p, withheld: p.allowed_use === 'off_record' })) };
  });
}

export async function getRestrictedPassage(ctx: Ctx, clientId: string, passageId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    if (!UUID.test(passageId)) throw notFound();
    const { rows: [r] } = await db.query('select passage_id, text from ib.restricted_passages where passage_id = $1 and collection_id = $2',
      [passageId, client.collection_id]);
    if (!r) throw notFound();
    await audit(db, ctx, client.collection_id, 'restricted_viewed', 'passage', passageId);
    return r;
  });
}

// ---------------------------------------------------------------------------- ideas
const IDEA_COLS = ['title', 'claim', 'claim_kind', 'reader', 'reader_decision', 'takeaway', 'angle', 'audience', 'pillar', 'format',
  'channel', 'author_id', 'rationale', 'evidence_gap', 'interview_question', 'ask_next_interview', 'notes', 'originality', 'icp_fit',
  'completeness', 'legacy_id'] as const;

export async function createIdea(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.IdeaCreate, body) as Record<string, unknown>;
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const cols = IDEA_COLS.filter((k) => input[k] !== undefined);
    const { rows: [idea] } = await db.query(
      `insert into ib.ideas (collection_id, created_by, updated_by, ${cols.join(', ')})
       values ($1, auth.uid(), auth.uid(), ${cols.map((_, i) => `$${i + 2}`).join(', ')}) returning id, revision, state`,
      [client.collection_id, ...cols.map((k) => input[k] ?? null)]);
    await audit(db, ctx, client.collection_id, 'idea_created', 'idea', idea.id);
    return idea;
  });
}

export async function updateIdea(ctx: Ctx, clientId: string, ideaId: string, body: unknown) {
  const input = S.parse(S.IdeaPatch, body) as Record<string, unknown> & { expected_revision: number };
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const idea = await requireIdea(db, client, ideaId);
    const cols = IDEA_COLS.filter((k) => input[k] !== undefined);
    if (!cols.length) return { id: idea.id, revision: idea.revision, state: idea.state };
    const { rows: [r] } = await db.query(
      `update ib.ideas set updated_by = auth.uid(), ${cols.map((k, i) => `${k} = $${i + 3}`).join(', ')}
        where id = $1 and revision = $2 returning id, revision, state`,
      [ideaId, input.expected_revision, ...cols.map((k) => input[k] ?? null)]);
    if (!r) throw conflict('stale_revision', 'This idea changed since you opened it. Reload and try again.', { current_revision: idea.revision });
    await audit(db, ctx, client.collection_id, 'idea_edited', 'idea', ideaId, { fields: cols });
    return r;
  });
}

export async function getIdea(ctx: Ctx, clientId: string, ideaId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const idea = await requireIdea(db, client, ideaId, { allowShared: true });
    const { rows: evidence } = await db.query(
      `select e.id, e.claim, e.excerpt, e.paraphrase, e.attribution, e.support, e.checked_at, ru.name as reviewer,
              p.id as passage_id, p.label, p.speaker, p.locator, p.allowed_use, s.id as source_id, s.title as source_title,
              s.kind as source_kind, s.external_id as source_ref, s.may_quote, s.may_paraphrase
         from ib.idea_evidence e
         left join ib.passages p on p.id = e.passage_id
         left join ib.sources s on s.id = p.source_id
         left join ib.users ru on ru.id = e.reviewer_id
        where e.idea_id = $1 order by e.created_at`, [ideaId]);
    const { rows: [author] } = idea.author_id
      ? await db.query('select id, name, speaker_key from ib.authors where id = $1', [idea.author_id]) : { rows: [null] };
    const { rows: posts } = await db.query(
      `select p.id, p.channel, p.status, p.published_at, p.url, p.external_id, a.name as author
         from ib.post_ideas pi join ib.posts p on p.id = pi.post_id left join ib.authors a on a.id = p.author_id
        where pi.idea_id = $1 or pi.idea_id in (select id from ib.ideas where shared_parent_id = $1 and collection_id = $2)
        order by p.published_at desc nulls last`, [ideaId, client.collection_id]);
    const { rows: parent } = idea.shared_parent_id
      ? await db.query('select id, title from ib.ideas where id = $1', [idea.shared_parent_id]) : { rows: [] };
    const problems = idea.collection_kind === 'client' ? await readinessProblems(db, ctx, idea) : [];
    const { collection_kind, ...rest } = idea;
    return { ...rest, shared: collection_kind === 'shared', author: author ?? null, evidence: evidence.map((e) => ({
      ...e, unavailable: !e.passage_id,
    })), posts, shared_parent: parent[0] ?? null, readiness_problems: problems };
  });
}

// Why an idea cannot be ready (or briefed) right now. Empty = ready.
export async function readinessProblems(db: Db, ctx: Ctx, idea: { id: string; author_id: string | null }) {
  const out: string[] = [];
  if (!idea.author_id) out.push('Choose the author this idea is for.');
  else {
    const { rows: [a] } = await db.query('select active from ib.authors where id = $1', [idea.author_id]);
    if (!a?.active) out.push('The author is inactive.');
  }
  const { rows: ev } = await db.query(
    `select e.id, e.support, e.reviewer_id, e.attribution, p.id as pid, p.label, p.speaker, p.allowed_use,
            s.title, s.may_paraphrase, s.may_quote, s.embargo_until
       from ib.idea_evidence e left join ib.passages p on p.id = e.passage_id left join ib.sources s on s.id = p.source_id
      where e.idea_id = $1`, [idea.id]);
  if (!ev.some((e) => ['supported', 'qualify'].includes(e.support) && e.reviewer_id && e.pid)) {
    out.push('Link at least one passage that supports the claim and mark it checked.');
  }
  const unchecked = ev.filter((e) => !e.reviewer_id).length;
  if (unchecked) out.push(`${unchecked} evidence item${unchecked > 1 ? 's are' : ' is'} not checked yet.`);
  for (const e of ev) {
    const where = e.pid ? `${e.title} ${e.label ?? ''}`.trim() : 'a removed source';
    if (!e.pid) { out.push('Evidence points to a source that was revoked or is no longer available.'); continue; }
    if (e.support === 'conflicting') out.push(`Conflicting evidence in ${where} must be resolved.`);
    if (e.support === 'unsupported') out.push(`Remove or fix the unsupported claim linked to ${where}.`);
    if (!e.attribution) out.push(`Attribution gap: ${where} has no confirmed speaker.`);
    if (e.allowed_use === 'unknown') out.push(`Permission to use ${where} is unknown.`);
    else if (!canUse(e)) out.push(`${e.title} has no confirmed permission to ${e.allowed_use === 'quote' ? 'quote or paraphrase' : 'paraphrase'}.`);
    if (e.embargo_until && new Date(e.embargo_until) > ctx.now) out.push(`${e.title} is under embargo until ${new Date(e.embargo_until).toISOString().slice(0, 10)}.`);
  }
  return [...new Set(out)];
}

export async function reviewIdea(ctx: Ctx, clientId: string, ideaId: string, body: unknown) {
  const input = S.parse(S.ReviewInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const idea = await requireIdea(db, client, ideaId);
    if (idea.revision !== input.expected_revision) {
      throw conflict('stale_revision', 'This idea changed since you opened it. Reload and try again.', { current_revision: idea.revision });
    }
    if (idea.state === 'merged') throw conflict('merged', 'Merged ideas cannot be reviewed');
    const next = { ready: 'ready', hold: 'held', reject: 'rejected', archive: 'archived', reopen: 'candidate' }[input.action];
    if (['hold', 'reject', 'archive'].includes(input.action) && !input.reason) throw invalid('Give a reason');
    if (input.action === 'ready') {
      const problems = await readinessProblems(db, ctx, idea);
      if (problems.length) throw conflict('not_ready', 'This idea is not ready yet', { problems });
    }
    const { rows: [r] } = await db.query(
      `update ib.ideas set state = $3, state_reason = $4, updated_by = auth.uid() where id = $1 and revision = $2
       returning id, revision, state`, [ideaId, input.expected_revision, next, input.reason ?? null]);
    if (!r) throw conflict('stale_revision', 'This idea changed since you opened it. Reload and try again.');
    await audit(db, ctx, client.collection_id, 'idea_reviewed', 'idea', ideaId, { action: input.action, from: idea.state, to: next });
    return r;
  });
}

// ---------------------------------------------------------------------------- evidence
export async function addEvidence(ctx: Ctx, clientId: string, ideaId: string, body: unknown) {
  const input = S.parse(S.EvidenceInput, body);
  if (!input.excerpt && !input.paraphrase) throw invalid('Give an exact excerpt or a paraphrase');
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const idea = await requireIdea(db, client, ideaId);
    const { rows: [p] } = await db.query(
      `select p.id, p.text, p.speaker, p.allowed_use, s.may_quote from ib.passages p join ib.sources s on s.id = p.source_id
        where p.id = $1 and p.collection_id = $2`, [input.passage_id, client.collection_id]);
    if (!p) throw notFound();
    if (!canQuote(p) && (repeatsVerbatim(input.paraphrase, p.text) || repeatsVerbatim(input.claim, p.text))) {
      throw invalid('This passage may not be quoted. Rewrite the claim and paraphrase in your own words.');
    }
    const { rows: [e] } = await db.query(
      `insert into ib.idea_evidence (collection_id, idea_id, passage_id, claim, excerpt, paraphrase, attribution, support, added_in_revision, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,auth.uid()) returning id, support`,
      [client.collection_id, ideaId, p.id, input.claim, input.excerpt ?? null, input.paraphrase ?? null, p.speaker ?? null,
       input.support, idea.revision]);
    await audit(db, ctx, client.collection_id, 'evidence_linked', 'idea', ideaId, { evidence_id: e.id, passage_id: p.id });
    return e;
  });
}

export async function updateEvidence(ctx: Ctx, clientId: string, ideaId: string, evidenceId: string, body: unknown) {
  const input = S.parse(S.EvidencePatch, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    await requireIdea(db, client, ideaId);
    if (!UUID.test(evidenceId)) throw notFound();
    const { rows: [cur] } = await db.query(
      `select e.id, p.text, p.allowed_use, s.may_quote from ib.idea_evidence e join ib.passages p on p.id = e.passage_id
         join ib.sources s on s.id = p.source_id where e.id = $1 and e.idea_id = $2`, [evidenceId, ideaId]);
    if (!cur) throw notFound();
    if (input.paraphrase && !canQuote(cur) && repeatsVerbatim(input.paraphrase, cur.text)) {
      throw invalid('This passage may not be quoted. Rewrite the paraphrase in your own words.');
    }
    const { rows: [e] } = await db.query(
      `update ib.idea_evidence set support = coalesce($2, support), paraphrase = coalesce($3, paraphrase),
              reviewer_id = case when $4 then auth.uid() else null end, checked_at = case when $4 then $5::timestamptz else null end
        where id = $1 returning id, support, checked_at`,
      [evidenceId, input.support ?? null, input.paraphrase ?? null, !!input.verified, ctx.now]);
    await audit(db, ctx, client.collection_id, input.verified ? 'evidence_checked' : 'evidence_edited', 'idea', ideaId, { evidence_id: evidenceId });
    return e;
  });
}

export async function removeEvidence(ctx: Ctx, clientId: string, ideaId: string, evidenceId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    await requireIdea(db, client, ideaId);
    if (!UUID.test(evidenceId)) throw notFound();
    const { rowCount } = await db.query('delete from ib.idea_evidence where id = $1 and idea_id = $2', [evidenceId, ideaId]);
    if (!rowCount) throw notFound();
    await audit(db, ctx, client.collection_id, 'evidence_removed', 'idea', ideaId, { evidence_id: evidenceId });
    return { removed: true };
  });
}

// ---------------------------------------------------------------------------- shared frameworks
export async function adaptShared(ctx: Ctx, clientId: string, ideaId: string, body: unknown) {
  const input = S.parse(S.AdaptInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const src = await requireIdea(db, client, ideaId, { allowShared: true });
    if (src.collection_kind !== 'shared') throw invalid('Only shared ideas can be adapted');
    const { rows: [idea] } = await db.query(
      `insert into ib.ideas (collection_id, title, claim, claim_kind, reader, reader_decision, takeaway, angle, audience, pillar, format,
         channel, author_id, notes, origin, shared_parent_id, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'shared_adaptation',$15,auth.uid(),auth.uid())
       returning id, revision, state`,
      [client.collection_id, src.title, src.claim, src.claim_kind, src.reader, src.reader_decision, src.takeaway, src.angle, src.audience,
       src.pillar, src.format, src.channel, input.author_id ?? null, input.notes ?? null, src.id]);
    await audit(db, ctx, client.collection_id, 'shared_adapted', 'idea', idea.id, { shared_parent_id: src.id });
    return idea;
  });
}

// ---------------------------------------------------------------------------- posts and coverage
export async function upsertPost(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.PostInput, body);
  if (input.status === 'published' && !input.published_at) throw invalid('A published post needs published_at');
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const vals = [client.collection_id, input.channel, input.external_id ?? null, input.author_id ?? null, input.status,
      input.published_at ?? null, input.url ?? null, input.text ?? null, input.summary ?? null];
    const { rows: [existing] } = input.external_id
      ? await db.query('select id from ib.posts where collection_id = $1 and channel = $2 and external_id = $3',
          [client.collection_id, input.channel, input.external_id])
      : { rows: [] };
    const { rows: [post] } = existing
      ? await db.query(
          `update ib.posts set author_id = $4, status = $5, published_at = $6, url = $7, text = coalesce($8, text), summary = coalesce($9, summary)
            where id = $10 and collection_id = $1 and channel = $2 and $3::text is not null returning *`, [...vals, existing.id])
      : await db.query(
          `insert into ib.posts (collection_id, channel, external_id, author_id, status, published_at, url, text, summary, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,auth.uid()) returning *`, vals);
    for (const iid of input.idea_ids ?? []) {
      await db.query(`insert into ib.post_ideas (post_id, idea_id, collection_id, linked_by) values ($1,$2,$3,auth.uid()) on conflict do nothing`,
        [post.id, iid, client.collection_id]);
    }
    await audit(db, ctx, client.collection_id, existing ? 'post_updated' : 'post_recorded', 'post', post.id,
      { status: post.status, linked: input.idea_ids?.length ?? 0 });
    return { ...post, created: !existing };
  });
}

export async function linkPost(ctx: Ctx, clientId: string, postId: string, body: unknown) {
  const input = S.parse(S.LinkInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    if (!UUID.test(postId)) throw notFound();
    const { rows: [p] } = await db.query('select id from ib.posts where id = $1 and collection_id = $2', [postId, client.collection_id]);
    if (!p) throw notFound();
    for (const iid of input.idea_ids) {
      await db.query(`insert into ib.post_ideas (post_id, idea_id, collection_id, linked_by) values ($1,$2,$3,auth.uid()) on conflict do nothing`,
        [postId, iid, client.collection_id]);
    }
    await audit(db, ctx, client.collection_id, 'post_linked', 'post', postId, { ideas: input.idea_ids.length });
    return { post_id: postId, linked: input.idea_ids };
  });
}

export async function listPosts(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select p.id, p.channel, p.external_id, p.status, p.published_at, p.url, p.summary, a.name as author,
              coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title)) from ib.post_ideas pi
                         join ib.ideas i on i.id = pi.idea_id where pi.post_id = p.id), '[]') as ideas
         from ib.posts p left join ib.authors a on a.id = p.author_id
        where p.collection_id = $1 order by coalesce(p.published_at, p.created_at) desc`, [client.collection_id]);
    return rows;
  });
}

export async function confirmCoverage(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.CoverageInput, body);
  if (new Date(input.ends_at) <= new Date(input.starts_at)) throw invalid('ends_at must be after starts_at');
  if (new Date(input.ends_at) > ctx.now) throw invalid('Coverage cannot be confirmed for future dates');
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const { rows: [w] } = await db.query(
      `insert into ib.coverage_windows (collection_id, channel, author_id, starts_at, ends_at, confirmed_by, confirmed_at, note)
       values ($1,$2,$3,$4,$5,auth.uid(),$6,$7) returning *`,
      [client.collection_id, input.channel, input.author_id ?? null, input.starts_at, input.ends_at, ctx.now, input.note ?? null]);
    await audit(db, ctx, client.collection_id, 'coverage_confirmed', 'coverage', w.id);
    return w;
  });
}

export function notFoundIfNot(x: unknown): asserts x {
  if (!x) throw notFound();
}
