// Acceptance tests 02 (confidentiality) and 03 (multiple clients), through the API and directly in SQL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as, C, fx, setupIdea, useFixtures } from './helpers.ts';

useFixtures();

test('02 a North-only user cannot discover CEDAR-927 by any route', async () => {
  const nora = as('north');
  const south = C(fx.south.id);
  const leak = (r: { body: unknown }) => JSON.stringify(r.body).includes('CEDAR-927');

  const me = await nora.get('/api/me');
  assert.deepEqual(me.body.clients.map((c: any) => c.name), ['North Association']);
  for (const path of [south, `${south}/sources`, `${south}/posts`, `${south}/ideas/${fx.ideas.pricing}`,
    `${south}/ideas/${fx.ideas.pricing}/trace`, `${south}/sources/${fx.sources.s01.id}`]) {
    const r = await nora.get(path);
    assert.equal(r.status, 404, path);
    assert.ok(!leak(r));
  }
  assert.equal((await nora.post(`${south}/search`, { query: 'CEDAR-927', states: ['ready', 'held', 'candidate'] })).status, 404);
  assert.equal((await nora.post(`${south}/ideas/${fx.ideas.pricing}/brief`)).status, 404);
  assert.equal((await nora.post(`${south}/ideas`, { title: 'x' })).status, 404);

  // South ids through the North client route are also opaque.
  const north = C(fx.north.id);
  for (const path of [`${north}/ideas/${fx.ideas.pricing}`, `${north}/ideas/${fx.ideas.pricing}/trace`, `${north}/sources/${fx.sources.s01.id}`,
    `${north}/passages/${fx.sources.s01.passages.p1}/restricted`]) {
    assert.equal((await nora.get(path)).status, 404, path);
  }
  const search = await nora.post(`${north}/search`, { query: 'CEDAR-927 pricing', states: ['ready', 'held', 'candidate'], include_shared: true });
  assert.equal(search.body.total, 0);
  assert.equal(search.body.held_count, 0);
  assert.ok(!leak({ body: { ...search.body, applied_filters: undefined } }), 'only the caller\'s own query is echoed');
  const linkSouth = await nora.post(`${north}/posts`, { status: 'planned', idea_ids: [fx.ideas.pricing] });
  assert.equal(linkSouth.status, 422, 'cannot link another client\'s idea');
  const evSouth = await nora.post(`${north}/ideas/${fx.ideas.board}/evidence`, { passage_id: fx.sources.s01.passages.p1, support: 'supported', claim: 'x', excerpt: 'Private' });
  assert.equal(evSouth.status, 404);

  // Direct SQL as the same user: row-level security, counts included.
  const rows = await nora.sql(`select count(*)::int as n from ib.ideas where title like '%CEDAR%'`);
  assert.equal(rows[0].n, 0);
  for (const t of ['ib.sources', 'ib.passages', 'ib.search_documents', 'ib.posts', 'ib.coverage_windows', 'ib.idea_evidence', 'ib.idea_versions', 'ib.clients', 'ib.collections']) {
    const r = await nora.sql(`select count(*)::int as n from ${t} where to_jsonb(${t.split('.')[1]})::text like '%${fx.south.collection}%' or to_jsonb(${t.split('.')[1]})::text like '%CEDAR%'`);
    assert.equal(r[0].n, 0, t);
  }
  await assert.rejects(nora.sql(`insert into ib.ideas (collection_id, title) values ($1, 'planted')`, [fx.south.collection]));
  const upd = await nora.sql(`update ib.ideas set title = 'hijack' where id = $1 returning id`, [fx.ideas.pricing]);
  assert.equal(upd.length, 0);
  await assert.rejects(nora.sql(`select * from ib.memberships where user_id <> auth.uid() union all select * from ib.memberships`).then((r) => {
    if (r.some((m: any) => m.collection_id === fx.south.collection)) throw new Error('saw South membership');
    throw new Error('ok');
  }), /ok/);
});

test('02 off-record PINE-481 stays out of search, sources, trace, briefs and logs', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const { id } = await setupIdea();
  const leak = (x: unknown) => JSON.stringify(x).includes('PINE-481');
  const ps = await nora.post(`${base}/search`, { query: 'PINE-481 restricted marker', states: ['ready', 'held', 'candidate'] });
  assert.ok(!leak({ ...ps.body, applied_filters: undefined }));
  assert.equal(ps.body.total, 0);
  assert.equal((await nora.post(`${base}/search`, { query: 'PINE-481' })).body.total, 0);
  const src = await nora.get(`${base}/sources/${fx.sources.i01.id}`);
  assert.ok(!leak(src.body));
  assert.equal(src.body.passages.find((p: any) => p.label === 'p4').withheld, true);
  assert.ok(!leak((await nora.get(`${base}/ideas/${id}/trace`)).body));
  assert.ok(!leak((await nora.post(`${base}/ideas/${id}/brief`)).body));
  assert.equal((await nora.sql(`select count(*)::int as n from ib.search_documents where search_text like '%PINE%'`))[0].n, 0);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.audit_events where meta::text like '%PINE%'`))[0].n, 0);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.passages where text like '%PINE%'`))[0].n, 0);

  // Restricted original: only a member explicitly allowed to review it, and the read is audited.
  const pid = fx.sources.i01.passages.p4;
  assert.equal((await nora.get(`${base}/passages/${pid}/restricted`)).status, 404);
  const dana = await as('dual').get(`${base}/passages/${pid}/restricted`);
  assert.equal(dana.status, 200);
  assert.equal(dana.body.text, 'Restricted marker PINE-481.');
});

test('03 dual-assigned strategist: North search excludes South; shared framework adaptation stays private', async () => {
  const dana = as('dual');
  const north = C(fx.north.id), south = C(fx.south.id);
  const all = ['ready', 'held', 'candidate'];
  const n = await dana.post(`${north}/search`, { query: 'pricing renewal', states: all });
  assert.ok(n.body.results.every((r: any) => !r.title.includes('CEDAR')));
  const s = await dana.post(`${south}/search`, { query: 'pricing', states: all });
  assert.equal(s.body.results[0].id, fx.ideas.pricing);

  // North adapts the shared framework with private notes and publishes it.
  const adapted = await dana.post(`${north}/ideas/${fx.ideas.framework}/adapt`, { author_id: fx.authors.casey, notes: 'North-only note: pair with the I-01 interview' });
  assert.equal(adapted.status, 201, JSON.stringify(adapted.body));
  await dana.post(`${north}/posts`, { status: 'published', published_at: '2026-12-01T15:00:00Z', author_id: fx.authors.casey, idea_ids: [adapted.body.id] });
  const nShared = await dana.post(`${north}/search`, { query: '90 days', include_shared: true, exclude_published_months: 6 });
  assert.ok(!nShared.body.results.some((r: any) => r.id === fx.ideas.framework), 'North sees the framework as used through its adaptation');

  // South sees only the original framework, with its own (empty) use history.
  const sam = as('south');
  const sShared = await sam.post(`${south}/search`, { query: '90 days', include_shared: true });
  assert.deepEqual(sShared.body.results.map((r: any) => [r.id, r.shared, r.last_used]), [[fx.ideas.framework, true, null]]);
  const orig = await sam.get(`${south}/ideas/${fx.ideas.framework}`);
  assert.equal(orig.status, 200);
  assert.equal(orig.body.notes, null);
  assert.deepEqual(orig.body.posts, []);
  assert.ok(!JSON.stringify(orig.body).includes('North-only note'));
  assert.equal((await sam.get(`${south}/ideas/${adapted.body.id}`)).status, 404);
  assert.equal((await sam.sql(`select count(*)::int as n from ib.ideas where shared_parent_id = $1`, [fx.ideas.framework]))[0].n, 0);

  // Only the curator can edit the shared original.
  const edit = await dana.sql(`update ib.ideas set title = 'changed' where id = $1 returning id`, [fx.ideas.framework]);
  assert.equal(edit.length, 0);
});

test('roles: admins need an explicit assignment; viewers read but cannot edit', async () => {
  const admin = as('admin');
  assert.deepEqual((await admin.get('/api/me')).body.clients, []);
  assert.equal((await admin.get(C(fx.north.id))).status, 404);
  assert.equal((await admin.sql('select count(*)::int as n from ib.ideas'))[0].n, 0);

  const vic = as('viewer');
  assert.equal((await vic.get(`${C(fx.north.id)}/ideas/${fx.ideas.board}`)).status, 200);
  const r = await vic.post(`${C(fx.north.id)}/ideas`, { title: 'viewer idea' });
  assert.equal(r.status, 403);
  assert.equal((await vic.post(`${C(fx.north.id)}/ideas/${fx.ideas.board}/brief`)).status, 200, 'viewers can read a ready brief');
});

test('sessions: unsigned or forged sessions are refused; cross-site writes are refused', async () => {
  const { app } = await import('./helpers.ts');
  assert.equal((await app.request('/api/me')).status, 401);
  const forged = Buffer.from(JSON.stringify({ uid: fx.users.dual, exp: 9e9 })).toString('base64url') + '.bad';
  assert.equal((await app.request('/api/me', { headers: { cookie: `ib_session=${forged}` } })).status, 401);
  const nora = as('north');
  const x = await nora.post(`${C(fx.north.id)}/ideas`, { title: 'csrf' }, { origin: 'https://evil.example', host: 'localhost' });
  assert.equal(x.status, 403);
});
