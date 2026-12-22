// CSV imports for existing ideas and post history: column mapping, a dry run with row-level
// errors and duplicate counts, a commit token bound to the file and client, and a reversible
// batch. The client always comes from the URL's authorised context, never from the file, and no
// column can grant approval, rights or access.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/pool.ts';
import { conflict, invalid, notFound } from './errors.ts';
import * as S from './schemas.ts';
import { audit, requireClient, requireEdit, run, type Client, type Ctx } from './core.ts';
import { sign } from '../http/session.ts';

export const TEMPLATES = {
  ideas: 'external_id,title,claim,reader_decision,pillar,author,source_ref,source_locator\n'
       + 'idea-01,Review the first missed step,Investigate setup before changing renewal emails,Where should we intervene?,Retention,Casey,I-01,00:03:10\n',
  posts: 'external_id,author,channel,status,published_at,url,text,idea_external_ids\n'
       + 'post-01,Casey,linkedin,published,2026-10-15T14:00:00Z,,Review where setup stopped,idea-01\n',
};

const FIELDS = {
  ideas: ['external_id', 'title', 'claim', 'claim_kind', 'reader', 'reader_decision', 'takeaway', 'angle', 'audience', 'pillar', 'format',
          'author', 'source_ref', 'source_locator', 'interview_question', 'evidence_gap', 'notes', 'originality', 'icp_fit', 'completeness'],
  posts: ['external_id', 'author', 'channel', 'status', 'published_at', 'url', 'text', 'summary', 'idea_external_ids'],
} as const;
const CLIENT_COLUMNS = ['client', 'client_id', 'client_name', 'client_slug'];
// Columns that would approve, grant rights or widen access are refused outright.
const FORBIDDEN = ['state', 'ready', 'approved', 'approval', 'approved_by', 'reviewer', 'verified', 'checked', 'role', 'access',
  'collection', 'collection_id', 'workspace', 'workspace_id', 'owner', 'permissions', 'allowed_use', 'may_quote', 'may_paraphrase',
  'may_process_externally', 'may_use_internal_research', 'may_name_subject', 'shared', 'visibility'];

// ------------------------------------------------------------------ CSV
export function parseCsv(src: string): string[][] {
  const s = src.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [], field = '', i = 0, quoted = false;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue; }
    if (ch === ',') { row.push(field); field = ''; i++; continue; }
    if (ch === '\r' || ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      i += ch === '\r' && s[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += ch; i++;
  }
  if (quoted) throw invalid('The CSV has an unclosed quote');
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

type Row = Record<string, string>;
type Issue = { row: number; messages: string[] };

function shape(kind: 'ideas' | 'posts', csv: string, mapping: Record<string, string>, client: Client) {
  const table = parseCsv(csv);
  if (table.length < 2) throw invalid('The CSV needs a header row and at least one data row');
  if (table.length > 5001) throw invalid('Imports are limited to 5,000 rows per file');
  const header = table[0].map((h) => {
    const k = h.trim().toLowerCase().replace(/\s+/g, '_');
    return (mapping[h.trim()] ?? mapping[k] ?? k).toLowerCase();
  });
  const fileErrors: string[] = [];
  const allowed = new Set<string>(FIELDS[kind]);
  const dupes = header.filter((h, i) => header.indexOf(h) !== i);
  if (dupes.length) fileErrors.push(`Duplicate columns: ${[...new Set(dupes)].join(', ')}`);
  for (const h of header) {
    if (FORBIDDEN.includes(h) || (kind === 'ideas' && h === 'status')) fileErrors.push(`Column "${h}" is not accepted: imports cannot approve ideas or change rights or access.`);
    else if (!allowed.has(h) && !CLIENT_COLUMNS.includes(h)) fileErrors.push(`Unknown column "${h}". Map it to a field or remove it.`);
  }
  if (kind === 'ideas' && !header.includes('title')) fileErrors.push('A "title" column is required');
  if (kind === 'posts' && !header.includes('status')) fileErrors.push('A "status" column is required');
  const rows: Row[] = table.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, (cells[i] ?? '').trim()])));
  // A client column may only repeat the client being imported into.
  const ok = new Set([client.id, client.name.toLowerCase(), client.slug.toLowerCase()]);
  for (const c of CLIENT_COLUMNS.filter((c) => header.includes(c))) {
    const bad = rows.filter((r) => r[c] && !ok.has(r[c].toLowerCase()));
    if (bad.length) fileErrors.push(`The "${c}" column names a different client on ${bad.length} row(s). Import each client's file from that client.`);
  }
  return { rows, fileErrors };
}

const tokenFor = (client: Client, kind: string, fileHash: string, mapping: Record<string, string>) =>
  sign(JSON.stringify(['import', client.collection_id, kind, fileHash, Object.entries(mapping).sort()]));

// ------------------------------------------------------------------ validate rows
type Plan = { row: number; external_id: string | null; values: Record<string, unknown>; evidence?: { passage_id: string; excerpt: string; attribution: string | null };
              idea_ids?: string[] };

async function planIdeas(db: Db, client: Client, rows: Row[]) {
  const errors: Issue[] = [], warnings: Issue[] = [], plans: Plan[] = [];
  let duplicates = 0;
  const authors = await authorMap(db, client);
  const seen = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const n = i + 2, errs: string[] = [], warns: string[] = [];
    const ext = r.external_id || null;
    if (!r.title) errs.push('title is required');
    for (const [k, v] of Object.entries(r)) {
      const max = k === 'title' ? 300 : ['pillar', 'format', 'external_id', 'author', 'source_ref', 'source_locator'].includes(k) ? 100 : k === 'notes' ? 4000 : 2000;
      if (v.length > max) errs.push(`${k} is longer than ${max} characters`);
    }
    if (ext && seen.has(ext)) errs.push(`external_id ${ext} appears twice in this file`);
    if (ext) seen.add(ext);
    if (ext && (await db.query('select 1 from ib.ideas where collection_id = $1 and legacy_id = $2', [client.collection_id, ext])).rowCount) {
      duplicates++; continue;
    }
    let author: string | null = null;
    if (r.author) { author = authors.get(r.author.toLowerCase()) ?? null; if (!author) errs.push(`unknown author "${r.author}"`); }
    const scores: Record<string, number | null> = {};
    for (const k of ['originality', 'icp_fit', 'completeness']) {
      if (!r[k]) { scores[k] = null; continue; }
      const v = Number(r[k]);
      if (!Number.isInteger(v) || v < 1 || v > 5) errs.push(`${k} must be a whole number from 1 to 5`); else scores[k] = v;
    }
    if (r.claim_kind && !['observation', 'measured_outcome', 'opinion', 'advice', 'open_question'].includes(r.claim_kind)) errs.push('claim_kind is not recognised');
    let evidence: Plan['evidence'];
    if (r.source_ref) {
      const { rows: [p] } = await db.query(
        `select p.id, p.text, p.speaker, p.allowed_use from ib.sources s join ib.source_versions v on v.source_id = s.id
           join ib.passages p on p.source_version_id = v.id
          where s.collection_id = $1 and s.external_id = $2 and ($3 = '' or p.locator = $3 or p.label = $3)
            and v.version = (select max(version) from ib.source_versions where source_id = s.id)
          order by p.seq limit 1`, [client.collection_id, r.source_ref, r.source_locator ?? '']);
      if (!p) warns.push(`source ${r.source_ref}${r.source_locator ? ` at ${r.source_locator}` : ''} was not found; no evidence linked`);
      else if (!['quote', 'paraphrase'].includes(p.allowed_use)) warns.push(`source ${r.source_ref} passage is ${p.allowed_use}; no evidence linked`);
      else evidence = { passage_id: p.id, excerpt: p.text, attribution: p.speaker };
    }
    if (!r.interview_question && !evidence) warns.push('no evidence linked: add a research question so the idea can be checked');
    if (errs.length) { errors.push({ row: n, messages: errs }); continue; }
    if (warns.length) warnings.push({ row: n, messages: warns });
    plans.push({ row: n, external_id: ext, evidence, values: {
      title: r.title, claim: r.claim || null, claim_kind: r.claim_kind || null, reader: r.reader || null, reader_decision: r.reader_decision || null,
      takeaway: r.takeaway || null, angle: r.angle || null, audience: r.audience || null, pillar: r.pillar || null, format: r.format || null,
      author_id: author, interview_question: r.interview_question || null,
      evidence_gap: r.evidence_gap || (evidence ? 'Imported evidence has not been checked yet.' : 'Imported without evidence.'),
      notes: r.notes || null, ...scores, legacy_id: ext,
    } });
  }
  return { errors, warnings, plans, duplicates };
}

async function planPosts(db: Db, client: Client, rows: Row[]) {
  const errors: Issue[] = [], warnings: Issue[] = [], plans: Plan[] = [];
  let duplicates = 0;
  const authors = await authorMap(db, client);
  const seen = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const n = i + 2, errs: string[] = [], warns: string[] = [];
    const ext = r.external_id || null;
    const channel = r.channel || 'linkedin';
    if (!['linkedin', 'newsletter', 'article'].includes(channel)) errs.push('channel must be linkedin, newsletter or article');
    if (!['planned', 'drafted', 'client_approved', 'published'].includes(r.status)) errs.push('status must be planned, drafted, client_approved or published');
    const at = r.published_at ? new Date(r.published_at) : null;
    if (r.published_at && (Number.isNaN(at!.getTime()) || !/\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(r.published_at))) {
      errs.push('published_at must be an ISO date-time with a time zone, such as 2026-10-15T14:00:00Z');
    }
    if (r.status === 'published' && !r.published_at) errs.push('a published post needs published_at');
    if (r.url && !/^https:\/\/\S+$/.test(r.url)) errs.push('url must start with https://');
    if (ext && seen.has(`${channel}:${ext}`)) errs.push(`external_id ${ext} appears twice in this file`);
    if (ext) seen.add(`${channel}:${ext}`);
    if (ext && (await db.query('select 1 from ib.posts where collection_id = $1 and channel = $2 and external_id = $3',
      [client.collection_id, channel, ext])).rowCount) { duplicates++; continue; }
    let author: string | null = null;
    if (r.author) { author = authors.get(r.author.toLowerCase()) ?? null; if (!author) errs.push(`unknown author "${r.author}"`); }
    const ideaIds: string[] = [];
    for (const ref of (r.idea_external_ids ?? '').split(/[;|\s]+/).filter(Boolean)) {
      const { rows: [idea] } = await db.query('select id from ib.ideas where collection_id = $1 and legacy_id = $2', [client.collection_id, ref]);
      if (idea) ideaIds.push(idea.id); else warns.push(`idea ${ref} was not found; the post text is kept without that link`);
    }
    if (errs.length) { errors.push({ row: n, messages: errs }); continue; }
    if (warns.length) warnings.push({ row: n, messages: warns });
    plans.push({ row: n, external_id: ext, idea_ids: ideaIds, values: {
      channel, external_id: ext, author_id: author, status: r.status, published_at: r.published_at || null, url: r.url || null,
      text: r.text || null, summary: r.summary || null,
    } });
  }
  return { errors, warnings, plans, duplicates };
}

async function authorMap(db: Db, client: Client) {
  const { rows } = await db.query('select id, name, speaker_key from ib.authors where collection_id = $1', [client.collection_id]);
  const m = new Map<string, string>();
  for (const a of rows) { m.set(a.name.toLowerCase(), a.id); if (a.speaker_key) m.set(a.speaker_key, a.id); }
  return m;
}

// Possible links for posts that arrived without idea ids. Suggestions only: a person confirms them.
async function suggestLinks(db: Db, client: Client, plans: Plan[]) {
  const out: { row: number; post_external_id: string | null; ideas: { id: string; title: string }[] }[] = [];
  for (const p of plans) {
    const text = (p.values.text ?? p.values.summary) as string | null;
    if ((p.idea_ids?.length ?? 0) > 0 || !text) continue;
    const { rows } = await db.query(
      `select i.id, i.title from ib.search_documents d join ib.ideas i on i.id = d.entity_id
        where d.collection_id = $1 and d.tsv @@ websearch_to_tsquery('english', $2) and i.state not in ('merged', 'rejected')
        order by ts_rank_cd(d.tsv, websearch_to_tsquery('english', $2)) desc limit 3`,
      [client.collection_id, text.split(/\s+/).slice(0, 30).join(' or ')]);
    if (rows.length) out.push({ row: p.row, post_external_id: p.external_id, ideas: rows });
  }
  return out;
}

// ------------------------------------------------------------------ preview / commit
export async function runImport(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.ImportInput, body);
  const mapping = input.mapping ?? {};
  const fileHash = createHash('sha256').update(input.csv).digest('hex');
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const { rows, fileErrors } = shape(input.kind, input.csv, mapping, client);
    const plan = fileErrors.length ? { errors: [], warnings: [], plans: [], duplicates: 0 }
      : input.kind === 'ideas' ? await planIdeas(db, client, rows) : await planPosts(db, client, rows);
    const summary = { kind: input.kind, rows: rows.length, valid: plan.plans.length, duplicates: plan.duplicates,
      errors: plan.errors, warnings: plan.warnings, file_errors: fileErrors };
    const { rows: [prior] } = await db.query(
      `select id from ib.import_batches where collection_id = $1 and kind = $2 and file_hash = $3 and status = 'committed'`,
      [client.collection_id, input.kind, fileHash]);

    if (input.dry_run) {
      return { ...summary, dry_run: true, already_imported_batch: prior?.id ?? null,
        sample: plan.plans.slice(0, 20).map((p) => ({ row: p.row, ...p.values, evidence_linked: !!p.evidence, linked_ideas: p.idea_ids?.length ?? 0 })),
        suggested_links: input.kind === 'posts' ? await suggestLinks(db, client, plan.plans) : [],
        commit_token: fileErrors.length || !plan.plans.length ? null : tokenFor(client, input.kind, fileHash, mapping) };
    }

    const want = Buffer.from(tokenFor(client, input.kind, fileHash, mapping));
    const got = Buffer.from(input.commit_token ?? '');
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      throw invalid('Run a preview of this exact file first and commit with its token');
    }
    if (fileErrors.length) throw invalid('Fix the file errors before importing', { file_errors: fileErrors });
    if (prior) throw conflict('already_imported', 'This file was already imported', { batch_id: prior.id });
    if (!plan.plans.length) throw invalid('No valid rows to import');

    const { rows: [batch] } = await db.query(
      `insert into ib.import_batches (collection_id, kind, file_hash, filename, row_count, created_count, skipped_count, summary, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,auth.uid()) returning id`,
      [client.collection_id, input.kind, fileHash, input.filename ?? null, rows.length, plan.plans.length,
       rows.length - plan.plans.length, JSON.stringify({ errors: plan.errors.length, warnings: plan.warnings.length, duplicates: plan.duplicates })]);
    const item = (kind: string, id: string, ext: string | null) => db.query(
      'insert into ib.import_items (batch_id, collection_id, entity_kind, entity_id, external_id) values ($1,$2,$3,$4,$5)',
      [batch.id, client.collection_id, kind, id, ext]);
    for (const p of plan.plans) {
      const v = p.values;
      if (input.kind === 'ideas') {
        const cols = Object.keys(v);
        const { rows: [idea] } = await db.query(
          `insert into ib.ideas (collection_id, origin, state, created_by, updated_by, ${cols.join(', ')})
           values ($1, 'import', 'candidate', auth.uid(), auth.uid(), ${cols.map((_, i) => `$${i + 2}`).join(', ')}) returning id`,
          [client.collection_id, ...cols.map((k) => v[k])]);
        await item('idea', idea.id, p.external_id);
        if (p.evidence) {
          await db.query(
            `insert into ib.idea_evidence (collection_id, idea_id, passage_id, claim, excerpt, attribution, support, added_in_revision, created_by)
             values ($1,$2,$3,$4,$5,$6,'supported',1,auth.uid())`,
            [client.collection_id, idea.id, p.evidence.passage_id, String(v.claim ?? v.title).slice(0, 1000), p.evidence.excerpt, p.evidence.attribution]);
        }
      } else {
        const { rows: [post] } = await db.query(
          `insert into ib.posts (collection_id, channel, external_id, author_id, status, published_at, url, text, summary, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,auth.uid()) returning id`,
          [client.collection_id, v.channel, v.external_id, v.author_id, v.status, v.published_at, v.url, v.text, v.summary]);
        await item('post', post.id, p.external_id);
        for (const iid of p.idea_ids ?? []) {
          await db.query('insert into ib.post_ideas (post_id, idea_id, collection_id, linked_by) values ($1,$2,$3,auth.uid()) on conflict do nothing',
            [post.id, iid, client.collection_id]);
        }
      }
    }
    await audit(db, ctx, client.collection_id, 'import_committed', 'import', batch.id, { kind: input.kind, created: plan.plans.length });
    return { ...summary, dry_run: false, batch_id: batch.id, created: plan.plans.length,
             suggested_links: input.kind === 'posts' ? await suggestLinks(db, client, plan.plans) : [] };
  });
}

export async function listImports(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select b.id, b.kind, b.filename, b.row_count, b.created_count, b.skipped_count, b.status, b.created_at, b.reverted_at, u.name as by
         from ib.import_batches b left join ib.users u on u.id = b.created_by where b.collection_id = $1 order by b.created_at desc`,
      [client.collection_id]);
    return rows;
  });
}

export async function revertImport(ctx: Ctx, clientId: string, batchId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    if (!/^[0-9a-f-]{36}$/i.test(batchId)) throw notFound();
    const { rows: [b] } = await db.query('select id from ib.import_batches where id = $1 and collection_id = $2', [batchId, client.collection_id]);
    if (!b) throw notFound();
    const { rows: [r] } = await db.query('select ib_private.revert_import($1) as r', [batchId]);
    return r.r;
  });
}
