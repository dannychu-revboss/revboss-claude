import { before, after, beforeEach } from 'node:test';
import { migrate } from '../src/db/migrate.ts';
import { seed, type Seed } from '../src/db/seed.ts';
import { closePool, asUser } from '../src/db/pool.ts';
import { createApp } from '../src/http/app.ts';
import { makeSession } from '../src/http/session.ts';

if (process.env.NODE_ENV !== 'test') throw new Error('run tests with NODE_ENV=test (npm test)');

export const app = createApp();
export let fx: Seed;

// Independent resets: schema once per file, fresh synthetic data before every test.
export function useFixtures() {
  before(async () => { await migrate(undefined, { reset: true }); });
  beforeEach(async () => { fx = await seed(); });
  after(async () => { await closePool(); });
}

type Res = { status: number; body: any };
export function as(userKey: keyof Seed['users'] | string) {
  const uid = (fx.users as Record<string, string>)[userKey] ?? userKey;
  const cookie = `ib_session=${makeSession(uid)}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const r = await app.request(path, {
      method, headers: { cookie, host: 'localhost', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    const json = (r.headers.get("content-type") ?? "").includes("json");
    return { status: r.status, body: text && json ? JSON.parse(text) : text || null };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b: unknown = {}, h?: Record<string, string>) => call('POST', p, b, h),
    patch: (p: string, b: unknown) => call('PATCH', p, b),
    del: (p: string) => call('DELETE', p),
    sql: <T = any>(text: string, params: unknown[] = []) => asUser(uid, async (db) => (await db.query(text, params)).rows as T[]),
  };
}

export const C = (clientId: string) => `/api/clients/${clientId}`;

// Builds the spec's positive North case: the setup idea backed by p1, limited by p3, checked and ready.
export async function setupIdea(user = 'north') {
  const u = as(user);
  const base = C(fx.north.id);
  const created = await u.post(`${base}/ideas`, {
    title: 'Check onboarding before rewriting the renewal email',
    claim: 'In one chapter, the team checked who had completed setup before editing renewal emails.',
    claim_kind: 'observation',
    reader: 'Association membership director',
    reader_decision: 'Which step should we investigate first?',
    takeaway: 'Compare setup completion with the renewal list.',
    pillar: 'Retention', format: 'Text', author_id: fx.authors.casey,
    interview_question: 'What did the team do after comparing those two lists?',
  });
  const id = created.body.id;
  const e1 = await u.post(`${base}/ideas/${id}/evidence`, {
    passage_id: fx.sources.i01.passages.p1, support: 'supported',
    claim: 'One chapter looked at setup completion first',
    paraphrase: 'Casey says one chapter reviewed who had completed setup ahead of any edits to its renewal message.',
  });
  const e3 = await u.post(`${base}/ideas/${id}/evidence`, {
    passage_id: fx.sources.i01.passages.p3, support: 'qualify',
    claim: 'No renewal impact was measured',
    paraphrase: 'Casey is clear the team never measured whether renewals changed.',
  });
  for (const e of [e1, e3]) await u.patch(`${base}/ideas/${id}/evidence/${e.body.id}`, { verified: true });
  const ready = await u.post(`${base}/ideas/${id}/review`, { action: 'ready', reason: 'Evidence checked', expected_revision: 1 });
  return { id, created, e1, e3, ready };
}

// ---------------------------------------------------------------- milestone 2 helpers
import '../src/service/intake.ts';   // registers the job handlers
export { drain, claimNext } from '../src/service/jobs.ts';
export { asAdmin } from '../src/db/pool.ts';

let keySeq = 0;
export const key = () => `test-key-${Date.now()}-${++keySeq}`;

export function upload(u: ReturnType<typeof as>, clientId: string, name: string, content: string | Buffer,
                       meta: Record<string, unknown> = {}, idem = key()) {
  return u.post(`${C(clientId)}/sources`, {
    kind: 'interview', title: `Upload ${name}`, default_use: 'paraphrase',
    permissions: { may_process_externally: true, may_paraphrase: true, may_quote: false }, ...meta,
    file: { name, content_base64: Buffer.from(content).toString('base64') },
  }, { 'idempotency-key': idem });
}

// A minimal text PDF. An empty string makes a page with no text (like a scan).
export function makePdf(pages: string[]): Buffer {
  const objs: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((t, i) => {
    const stream = t ? `BT /F1 12 Tf 72 720 Td (${t.replace(/[()\\]/g, '\\$&')}) Tj ET` : '';
    objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objs[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  for (let id = 1; id < objs.length; id++) { offs[id] = out.length; out += `${id} 0 obj\n${objs[id]}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offs.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
       + `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// The spec's interview as a WebVTT file: Casey, the interviewer, Casey.
export const INTERVIEW_VTT = `WEBVTT

00:03:10.000 --> 00:03:28.000
<v Casey>In one chapter we tried a different order. Before we changed the renewal email, we checked which members had finished setup.

00:03:29.000 --> 00:03:36.000
<v Interviewer>So did that raise renewals by 20 percent?

00:03:37.000 --> 00:03:40.000
<v Casey>We did not measure a change in renewals.
`;
