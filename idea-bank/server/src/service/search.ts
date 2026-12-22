// Bank search: hard filters (scope, state, author, pillar, evidence kind, usage) first, then
// PostgreSQL full-text ranking with weighted fields. Never pads results and never widens the
// client or time range. Usage is derived from linked published posts; unknown coverage keeps an
// idea out of strict "unused" results and in a separately labelled review queue.
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.ts';
import { type Client, type Ctx, requireClient, run } from './core.ts';
import { invalid } from './errors.ts';
import * as S from './schemas.ts';

export async function usageBounds(db: Db, ctx: Ctx, client: Client, months: number) {
  const { rows: [r] } = await db.query(
    `select (($1::timestamptz at time zone $2) - make_interval(months => $3)) at time zone $2 as cutoff`,
    [ctx.now, client.time_zone, months]);
  return r.cutoff as Date;
}

export async function coverageConfirmed(db: Db, client: Client, channel: string, from: Date, to: Date, authorId: string | null) {
  const { rows: [r] } = await db.query(
    `select coalesce(range_agg(tstzrange(starts_at, ends_at, '[]')) @> tstzrange($3, $4, '[]'), false) as ok
       from ib.coverage_windows
      where collection_id = $1 and channel = $2 and (author_id is null or ($5::uuid is not null and author_id = $5))`,
    [client.collection_id, channel, from, to, authorId]);
  return !!r.ok;
}

const filterHash = (f: S.SearchFilters, clientId: string) => createHash('sha256')
  .update(JSON.stringify({ ...f, cursor: undefined, clientId })).digest('hex').slice(0, 16);

export async function search(ctx: Ctx, clientId: string, body: unknown) {
  const f = S.parse(S.SearchInput, body);
  const limit = Math.min(f.limit, 50);
  const hash = filterHash(f, clientId);
  let offset = 0;
  if (f.cursor) {
    try {
      const c = JSON.parse(Buffer.from(f.cursor, 'base64url').toString());
      if (c.h !== hash || !Number.isInteger(c.o) || c.o < 0) throw new Error();
      offset = c.o;
    } catch { throw invalid('This cursor belongs to a different search. Start the search again.'); }
  }
  const channel = 'linkedin';

  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const warnings: string[] = [];
    const collections = [client.collection_id];
    if (f.include_shared) {
      const { rows } = await db.query(`select id from ib.collections where kind = 'shared'`);
      collections.push(...rows.map((r) => r.id));
    }
    const months = f.exclude_published_months ?? null;
    const cutoff = months ? await usageBounds(db, ctx, client, months) : null;
    const usageAuthor = f.usage_scope === 'author' ? f.author_id ?? null : null;
    const covered = cutoff ? await coverageConfirmed(db, client, channel, cutoff, ctx.now, usageAuthor) : null;
    if (cutoff && !covered) warnings.push('Post history is not confirmed for this period, so "unused" cannot be proven. Those ideas are listed separately for review.');

    const q = f.query.trim();
    const states = [...new Set([...f.states, 'held'])];
    const { rows } = await db.query(
      `with q as (select case when $1 = '' then null else websearch_to_tsquery('english', $1) end as tsq)
       select i.id, i.title, i.claim, i.reader, i.reader_decision, i.takeaway, i.pillar, i.format, i.state, i.revision,
              i.author_id, a.name as author_name, i.collection_id <> $2 as shared, i.legacy_id, i.ask_next_interview,
              i.originality, i.icp_fit, i.completeness,
              case when q.tsq is null then 0 else ts_rank_cd(sd.tsv, q.tsq) end as rank,
              coalesce(to_tsvector('english', coalesce(i.title, '')) @@ q.tsq, false) as m_title,
              coalesce(to_tsvector('english', coalesce(i.claim, '')) @@ q.tsq, false) as m_claim,
              coalesce(to_tsvector('english', coalesce(i.reader_decision, '')) @@ q.tsq, false) as m_decision,
              coalesce(to_tsvector('english', concat_ws(' ', i.reader, i.audience)) @@ q.tsq, false) as m_reader,
              coalesce(to_tsvector('english', coalesce(i.pillar, '')) @@ q.tsq, false) as m_pillar,
              coalesce(to_tsvector('english', concat_ws(' ', i.takeaway, i.angle)) @@ q.tsq, false) as m_takeaway,
              coalesce(ts_filter(sd.tsv, '{c}') @@ q.tsq, false) as m_evidence,
              (i.id::text = $1 or i.legacy_id = $1) as m_id,
              ev.kinds as evidence_kinds, coalesce(ev.checked, 0) as evidence_checked, coalesce(ev.firsthand, 0) as firsthand,
              u.last_used, coalesce(u.pipeline, 0) as in_pipeline
         from ib.ideas i
         join ib.search_documents sd on sd.entity_id = i.id
         cross join q
         left join ib.authors a on a.id = i.author_id
         left join lateral (
           select array_agg(distinct s.kind) as kinds, count(*) filter (where e.reviewer_id is not null)::int as checked,
                  count(*) filter (where e.reviewer_id is not null and s.kind = 'interview' and e.attribution is not null
                                     and e.attribution = a.speaker_key)::int as firsthand
             from ib.idea_evidence e join ib.passages p on p.id = e.passage_id join ib.sources s on s.id = p.source_id
            where e.idea_id = i.id and e.support in ('supported', 'qualify')) ev on true
         left join lateral (
           select max(p.published_at) filter (where p.status = 'published' and p.published_at <= $3) as last_used,
                  count(*) filter (where p.status in ('planned', 'drafted', 'client_approved'))::int as pipeline
             from ib.post_ideas pi join ib.posts p on p.id = pi.post_id
            where (pi.idea_id = i.id or pi.idea_id in (select x.id from ib.ideas x where x.shared_parent_id = i.id and x.collection_id = $2))
              and ($4::uuid is null or p.author_id = $4)) u on true
        where i.collection_id = any($5::uuid[])
          and i.state = any($6::text[])
          and ($7::uuid is null or i.author_id = $7 or i.collection_id <> $2)
          and ($8::text[] is null or i.pillar = any($8))
          and ($9::text[] is null or ev.kinds && $9::text[])
          and ($10::boolean is null or i.ask_next_interview = $10)
          and (q.tsq is null or sd.tsv @@ q.tsq or i.id::text = $1 or i.legacy_id = $1)`,
      [q, client.collection_id, ctx.now, usageAuthor, collections, states, f.author_id ?? null, f.pillars?.length ? f.pillars : null,
       f.evidence_kinds?.length ? f.evidence_kinds : null, f.ask_next_interview ?? null]);

    const usageState = (r: { last_used: Date | null }) => {
      if (!cutoff) return r.last_used ? 'used' : 'no_linked_use';
      if (r.last_used && r.last_used >= cutoff) return 'used_recently';
      if (f.require_confirmed_history && !covered) return 'unknown';
      return 'unused';
    };
    const decorate = (r: Record<string, any>) => ({
      id: r.id, title: r.title, claim: r.claim, reader: r.reader, reader_decision: r.reader_decision, takeaway: r.takeaway,
      pillar: r.pillar, format: r.format, state: r.state, revision: r.revision, shared: r.shared, legacy_id: r.legacy_id,
      author: r.author_id ? { id: r.author_id, name: r.author_name } : null, ask_next_interview: r.ask_next_interview,
      scores: { originality: r.originality, icp_fit: r.icp_fit, completeness: r.completeness },
      evidence_kinds: r.evidence_kinds ?? [], evidence_checked: r.evidence_checked,
      last_used: r.last_used, in_pipeline: r.in_pipeline, usage: usageState(r as { last_used: Date | null }),
      reason: reason(r, q, months, covered, f),
    });
    const order = (a: Record<string, any>, b: Record<string, any>) =>
      (Number(b.m_id) - Number(a.m_id)) || (b.rank - a.rank) ||
      (Number(!!f.reader && b.reader === f.reader) - Number(!!f.reader && a.reader === f.reader)) ||
      (b.firsthand - a.firsthand) || String(a.id).localeCompare(String(b.id));

    const passesUsage = (r: Record<string, any>) => !cutoff || usageState(r as { last_used: Date | null }) === 'unused';
    const wanted = rows.filter((r) => f.states.includes(r.state));
    const eligible = wanted.filter(passesUsage).sort(order);
    const uncertain = wanted.filter((r) => usageState(r as { last_used: Date | null }) === 'unknown').sort(order);
    const held = f.states.includes('held') ? 0
      : rows.filter((r) => r.state === 'held' && !r.shared && (!cutoff || usageState(r as { last_used: Date | null }) !== 'used_recently')).length;

    const page = eligible.slice(offset, offset + limit);
    const next = offset + limit < eligible.length
      ? Buffer.from(JSON.stringify({ o: offset + limit, h: hash })).toString('base64url') : null;
    if (q && !eligible.length && !uncertain.length) warnings.push('Nothing matches. Try fewer words or remove a filter.');

    return {
      applied_filters: { ...f, limit, cursor: undefined, client_id: client.id },
      date_bounds: cutoff ? { now: ctx.now, cutoff, months, time_zone: client.time_zone, coverage_confirmed: covered, channel } : null,
      results: page.map(decorate),
      total: eligible.length,
      held_count: held,
      review_queue: { label: 'Use unknown: history not confirmed', count: uncertain.length, results: uncertain.slice(0, 10).map(decorate) },
      warnings,
      next_cursor: next,
      best_id: page[0]?.id ?? null,
    };
  });
}

function reason(r: Record<string, any>, q: string, months: number | null, covered: boolean | null, f: S.SearchFilters) {
  const parts: string[] = [];
  if (q) {
    const fields = [['m_title', 'title'], ['m_claim', 'claim'], ['m_decision', 'reader decision'], ['m_reader', 'audience'],
      ['m_pillar', 'pillar'], ['m_takeaway', 'takeaway'], ['m_evidence', 'evidence']].filter(([k]) => r[k]).map(([, l]) => l);
    if (r.m_id) parts.push('Exact ID match.');
    else parts.push(fields.length ? `Matches “${q}” in the ${join(fields)}.` : `Matches “${q}” across several fields.`);
  }
  if (r.evidence_checked) {
    const kinds = (r.evidence_kinds ?? []) as string[];
    parts.push(`${r.evidence_checked} checked passage${r.evidence_checked > 1 ? 's' : ''}${kinds.length ? ` from ${join(kinds.map((k) => k.replace('_', ' ') + 's'))}` : ''}${r.firsthand ? `, ${r.firsthand} in the author's own words` : ''}.`);
  } else parts.push('No checked evidence yet.');
  if (months) {
    if (r.last_used && covered !== null) parts.push(`Last published ${new Date(r.last_used).toISOString().slice(0, 10)}.`);
    else if (covered) parts.push(`Not published in the past ${months} months (history confirmed).`);
    else if (f.require_confirmed_history) parts.push(`No linked post in the past ${months} months, but history is not confirmed.`);
    else parts.push(`No linked post in the past ${months} months (history not confirmed).`);
  } else if (r.last_used) parts.push(`Last published ${new Date(r.last_used).toISOString().slice(0, 10)}.`);
  if (r.in_pipeline) parts.push(`${r.in_pipeline} planned or drafted post${r.in_pipeline > 1 ? 's' : ''} already use it.`);
  return parts.join(' ');
}

const join = (a: string[]) => a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
