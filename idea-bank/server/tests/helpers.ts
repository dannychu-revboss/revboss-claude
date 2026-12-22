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
    return { status: r.status, body: text ? JSON.parse(text) : null };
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
