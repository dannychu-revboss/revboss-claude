// M1 demo path and acceptance test 01 (attribution).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as, C, fx, setupIdea, useFixtures } from './helpers.ts';

useFixtures();

test('M1 journey: create, verify, find, brief, publish, drop out of unused search', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const { id, ready } = await setupIdea();
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.state, 'ready');

  const q = { query: 'renewal setup', exclude_published_months: 6, limit: 10 };
  const found = await nora.post(`${base}/search`, q);
  assert.equal(found.status, 200);
  assert.equal(found.body.results[0].id, id);
  assert.equal(found.body.date_bounds.cutoff, '2026-06-22T17:00:00.000Z');
  assert.equal(found.body.date_bounds.coverage_confirmed, true);
  assert.match(found.body.results[0].reason, /Not published in the past 6 months \(history confirmed\)/);
  assert.ok(!found.body.results.some((r: any) => r.title === 'Opens are not renewals'), 'recently published idea excluded');

  const brief = await nora.post(`${base}/ideas/${id}/brief`);
  assert.equal(brief.status, 200, JSON.stringify(brief.body));
  assert.match(brief.body.markdown, /Draft one LinkedIn post for Casey, aimed at association membership directors/);
  assert.match(brief.body.markdown, /Interview I-01, Casey, 00:03:10, passage p1\. .*Paraphrase only\./);
  assert.match(brief.body.markdown, /\*\*Open question\*\* — What did the team do after comparing those two lists\?/);

  // Copying a brief is audited but does not count as a use.
  const still = await nora.post(`${base}/search`, q);
  assert.equal(still.body.results[0].id, id);

  const post = await nora.post(`${base}/posts`, { external_id: 'post-77', author_id: fx.authors.casey, status: 'published',
    published_at: '2026-12-20T15:00:00Z', idea_ids: [id] });
  assert.equal(post.status, 200, JSON.stringify(post.body));

  const after = await nora.post(`${base}/search`, q);
  assert.ok(!after.body.results.some((r: any) => r.id === id), 'published idea drops out of the unused search');
  const plain = await nora.post(`${base}/search`, { query: 'renewal setup' });
  assert.equal(plain.body.results[0].id, id, 'still findable without the usage filter');
  assert.match(plain.body.results[0].reason, /Last published 2026-12-20/);

  const audit = await nora.sql(`select action from ib.audit_events where entity_id = $1 order by id`, [id]);
  assert.ok(audit.some((a) => a.action === 'brief_copied'));
});

test('01 attribution: p1 supports, p3 limits, interviewer and off-record never become evidence, brief has no verbatim p1', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const { id } = await setupIdea();
  const p = fx.sources.i01.passages;

  const interviewer = await nora.post(`${base}/ideas/${id}/evidence`, { passage_id: p.p2, support: 'supported',
    claim: 'Renewals rose 20 percent', paraphrase: 'Renewals went up by a fifth.' });
  assert.equal(interviewer.status, 422);
  assert.match(interviewer.body.error.message, /internal passages cannot support a claim/);

  const offRecord = await nora.post(`${base}/ideas/${id}/evidence`, { passage_id: p.p4, support: 'supported',
    claim: 'Restricted', paraphrase: 'Something restricted.' });
  assert.equal(offRecord.status, 422);

  const verbatim = await nora.post(`${base}/ideas/${id}/evidence`, { passage_id: p.p1, support: 'supported',
    claim: 'Setup first', paraphrase: 'Before we changed the renewal email, we checked which members had finished setup.' });
  assert.equal(verbatim.status, 422, 'paraphrase-only passage cannot be pasted verbatim');

  const badExcerpt = await nora.post(`${base}/ideas/${id}/evidence`, { passage_id: p.p1, support: 'supported',
    claim: 'Renewals doubled', excerpt: 'renewals doubled after we checked setup' });
  assert.equal(badExcerpt.status, 422, 'an invented excerpt is rejected');

  const idea = await nora.get(`${base}/ideas/${id}`);
  const ev = idea.body.evidence;
  assert.deepEqual(ev.map((e: any) => [e.label, e.support, e.attribution]), [['p1', 'supported', 'casey'], ['p3', 'qualify', 'casey']]);

  const brief = await nora.post(`${base}/ideas/${id}/brief`);
  const md: string = brief.body.markdown;
  assert.ok(!md.includes('Before we changed the renewal email'), 'no verbatim p1');
  assert.ok(!md.includes('We did not measure a change in renewals'), 'no verbatim p3');
  assert.ok(!/20 ?percent|20%/.test(md), "the interviewer's question never appears");
  assert.ok(!md.includes('PINE-481'));
  assert.match(md, /No renewal impact was measured\. Paraphrase only\..*keep the limitation/);
  assert.match(md, /In one chapter/, 'keeps the one-chapter scope');

  const tr = await nora.get(`${base}/ideas/${id}/trace`);
  const ctx = tr.body.rows.flatMap((r: any) => r.context);
  assert.ok(ctx.some((c: any) => c.label === 'p2' && c.note?.startsWith('Internal context')), 'p2 shown as reviewer context');
  assert.ok(ctx.some((c: any) => c.label === 'p4' && c.text === null), 'p4 withheld in trace');
  assert.ok(!JSON.stringify(tr.body).includes('PINE-481'));
});

test('ready needs author, checked evidence and confirmed rights; blocked briefs say why', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const created = await nora.post(`${base}/ideas`, { title: 'Bare idea', interview_question: 'What happened next?' });
  assert.equal(created.status, 201);
  const notReady = await nora.post(`${base}/ideas/${created.body.id}/review`, { action: 'ready', expected_revision: 1 });
  assert.equal(notReady.status, 409);
  assert.ok(notReady.body.error.details.problems.some((p: string) => /author/.test(p)));
  assert.ok(notReady.body.error.details.problems.some((p: string) => /supports the claim/.test(p)));
  const blocked = await nora.post(`${base}/ideas/${created.body.id}/brief`);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'brief_blocked');

  // Unknown permissions block readiness.
  const src = await nora.post(`${base}/sources`, { kind: 'note', title: 'Hallway notes', text: 'Casey: We moved the orientation call to week one.',
    default_use: 'paraphrase' }, { 'idempotency-key': 'k-unknown-rights' });
  assert.equal(src.status, 201, JSON.stringify(src.body));
  const ideaId = (await nora.post(`${base}/ideas`, { title: 'Orientation in week one', author_id: fx.authors.casey })).body.id;
  const ev = await nora.post(`${base}/ideas/${ideaId}/evidence`, { passage_id: src.body.passages[0].id, support: 'supported',
    claim: 'Orientation moved earlier', paraphrase: 'Casey says orientation now happens in the first week.' });
  assert.equal(ev.status, 201, JSON.stringify(ev.body));
  await nora.patch(`${base}/ideas/${ideaId}/evidence/${ev.body.id}`, { verified: true });
  const r = await nora.post(`${base}/ideas/${ideaId}/review`, { action: 'ready', expected_revision: 1 });
  assert.equal(r.status, 409);
  assert.ok(r.body.error.details.problems.some((p: string) => /no confirmed permission/.test(p)), JSON.stringify(r.body));
});
