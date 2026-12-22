// Acceptance test 06 (usage) and the "never pad" part of test 11.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as, C, fx, setupIdea, useFixtures } from './helpers.ts';

useFixtures();
const q = { query: 'renewal setup', exclude_published_months: 6 };

test('06 a publication exactly at the cutoff excludes the idea; one second earlier does not', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const { id } = await setupIdea();
  const post = await nora.post(`${base}/posts`, { external_id: 'edge', status: 'published', published_at: '2026-06-22T16:59:59Z', idea_ids: [id] });
  assert.ok((await nora.post(`${base}/search`, q)).body.results.some((r: any) => r.id === id), 'one second before the cutoff: unused');
  await nora.post(`${base}/posts`, { external_id: 'edge', status: 'published', published_at: '2026-06-22T17:00:00Z' });
  const at = await nora.post(`${base}/search`, q);
  assert.ok(!at.body.results.some((r: any) => r.id === id), 'exactly at the cutoff: used');
  assert.equal(post.body.created, true);
});

test('06 planned, drafted, approved, future-dated and exported items do not count as published', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  const { id } = await setupIdea();
  for (const [i, status] of ['planned', 'drafted', 'client_approved'].entries()) {
    await nora.post(`${base}/posts`, { external_id: `pipe-${i}`, status, idea_ids: [id] });
  }
  await nora.post(`${base}/posts`, { external_id: 'future', status: 'published', published_at: '2027-01-15T15:00:00Z', idea_ids: [id] });
  await nora.post(`${base}/ideas/${id}/brief`);
  const r = await nora.post(`${base}/search`, q);
  const hit = r.body.results.find((x: any) => x.id === id);
  assert.ok(hit, 'still unused');
  assert.equal(hit.in_pipeline, 3);
  assert.match(hit.reason, /3 planned or drafted posts already use it/);
});

test("06 South's unconfirmed history fails a strict unused filter and goes to a labelled review queue", async () => {
  const sam = as('south');
  const r = await sam.post(`${C(fx.south.id)}/search`, { query: 'pricing', exclude_published_months: 6 });
  assert.equal(r.body.date_bounds.coverage_confirmed, false);
  assert.equal(r.body.results.length, 0);
  assert.equal(r.body.review_queue.count, 1);
  assert.equal(r.body.review_queue.results[0].usage, 'unknown');
  assert.match(r.body.warnings.join(' '), /not confirmed/);
  const loose = await sam.post(`${C(fx.south.id)}/search`, { query: 'pricing', exclude_published_months: 6, require_confirmed_history: false });
  assert.equal(loose.body.results.length, 1);
  assert.match(loose.body.results[0].reason, /history not confirmed/);

  // Confirming the missing months makes the strict search answerable.
  await sam.post(`${C(fx.south.id)}/coverage`, { starts_at: '2026-06-01T05:00:00Z', ends_at: '2026-10-01T05:00:00Z' });
  const strict = await sam.post(`${C(fx.south.id)}/search`, { query: 'pricing', exclude_published_months: 6 });
  assert.equal(strict.body.date_bounds.coverage_confirmed, true);
  assert.equal(strict.body.results.length, 1);
});

test('11 ten requested with three eligible yields three, and held ideas are counted separately', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  await setupIdea();
  const r = await nora.post(`${base}/search`, { query: '', limit: 10 });
  assert.equal(r.body.results.length, 3, JSON.stringify(r.body.results.map((x: any) => x.title)));
  assert.equal(r.body.next_cursor, null);
  assert.equal(r.body.held_count, 1);
  const unused = await nora.post(`${base}/search`, { query: '', limit: 10, exclude_published_months: 6 });
  assert.equal(unused.body.results.length, 2);
});

test('pagination is deterministic and tied to the filters', async () => {
  const nora = as('north');
  const base = C(fx.north.id);
  await setupIdea();
  const p1 = await nora.post(`${base}/search`, { query: '', limit: 2 });
  assert.equal(p1.body.results.length, 2);
  const p2 = await nora.post(`${base}/search`, { query: '', limit: 2, cursor: p1.body.next_cursor });
  assert.equal(p2.body.results.length, 1);
  const ids = [...p1.body.results, ...p2.body.results].map((r: any) => r.id);
  assert.equal(new Set(ids).size, 3);
  const wrong = await nora.post(`${base}/search`, { query: 'other', limit: 2, cursor: p1.body.next_cursor });
  assert.equal(wrong.status, 422);
});
