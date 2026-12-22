// CSV imports (preview, commit, revert), saved searches and shortlists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFixtures, as, fx, C, setupIdea } from './helpers.ts';
import { parseCsv } from '../src/service/imports.ts';

useFixtures();

const IDEAS_CSV = [
  'External ID,Title,Claim,Pillar,Author,Source Ref,Source Locator,Interview Question,Originality',
  'leg-01,Check setup before renewal copy,"Setup completion, not copy, was the first check",Retention,Casey,I-01,00:03:10,,4',
  'leg-02,"Quote ""the board"" carefully",Board terms shape budgets,Governance,casey,,,What changed after the term moved?,',
  'leg-03,,Missing title row,Retention,Casey,,,,',
  'leg-04,Unknown author idea,Something,Retention,Pat,,,,9',
].join('\r\n');

test('CSV parser handles quotes, commas, CRLF and a BOM', () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, y","he said ""hi"""\n\n'), [['a', 'b'], ['x, y', 'he said "hi"']]);
  assert.throws(() => parseCsv('a,"b'), /unclosed quote/);
});

test('idea import: preview, commit with token, duplicate skip, then revert', async () => {
  const nora = as('north');
  const base = `${C(fx.north.id)}/imports`;
  const tpl = await nora.get(`${base}/templates/ideas`);
  assert.equal(tpl.status, 200);

  const preview = await nora.post(base, { kind: 'ideas', filename: 'legacy.csv', csv: IDEAS_CSV });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.dry_run, true);
  assert.equal(preview.body.rows, 4);
  assert.equal(preview.body.valid, 2);
  assert.deepEqual(preview.body.errors.map((e: any) => e.row), [4, 5]);
  assert.match(preview.body.errors[1].messages.join(' '), /unknown author "Pat"/);
  assert.match(preview.body.errors[1].messages.join(' '), /originality must be/);
  assert.equal(preview.body.sample[0].evidence_linked, true);
  assert.equal(preview.body.sample[1].title, 'Quote "the board" carefully');
  assert.ok(preview.body.commit_token);
  // Nothing written by a preview.
  assert.equal((await nora.sql(`select count(*)::int as n from ib.ideas where origin = 'import'`))[0].n, 0);

  // The token is bound to the file: a changed file or a forged token is refused.
  assert.equal((await nora.post(base, { kind: 'ideas', csv: IDEAS_CSV + '\r\nleg-05,Extra,,,,,,,', dry_run: false,
    commit_token: preview.body.commit_token })).status, 422);
  assert.equal((await nora.post(base, { kind: 'ideas', csv: IDEAS_CSV, dry_run: false, commit_token: 'x' })).status, 422);
  // Viewers cannot import.
  assert.equal((await as('viewer').post(base, { kind: 'ideas', csv: IDEAS_CSV })).status, 403);

  const commit = await nora.post(base, { kind: 'ideas', filename: 'legacy.csv', csv: IDEAS_CSV, dry_run: false, commit_token: preview.body.commit_token });
  assert.equal(commit.status, 200);
  assert.equal(commit.body.created, 2);
  const ideas = await nora.sql(`select id, title, state, origin, legacy_id, originality from ib.ideas where origin = 'import' order by legacy_id`);
  assert.deepEqual(ideas.map((i: any) => [i.legacy_id, i.state, i.originality]), [['leg-01', 'candidate', 4], ['leg-02', 'candidate', null]]);
  const ev = await nora.sql(`select checked_at, reviewer_id from ib.idea_evidence where idea_id = $1`, [ideas[0].id]);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].checked_at, null, 'imported evidence is never pre-approved');
  // Imported ideas show in the Inbox for review.
  const inbox = (await nora.get(`${C(fx.north.id)}/inbox`)).body;
  assert.ok(inbox.suggestions.some((s: any) => s.title === 'Check setup before renewal copy' && s.origin === 'import'));

  // Same file again: refused. A different file with the same ids: rows skipped as duplicates.
  assert.equal((await nora.post(base, { kind: 'ideas', csv: IDEAS_CSV, dry_run: false, commit_token: preview.body.commit_token })).status, 409);
  const again = await nora.post(base, { kind: 'ideas', csv: IDEAS_CSV.replace('leg-04,Unknown author idea,Something,Retention,Pat,,,,9', 'leg-05,New idea,Claim,Retention,Casey,,,Ask?,') });
  assert.equal(again.body.duplicates, 2);
  assert.equal(again.body.valid, 1);

  // Edited imports survive a revert; untouched ones are removed.
  const edited = ideas[1];
  assert.equal((await nora.patch(`${C(fx.north.id)}/ideas/${edited.id}`, { pillar: 'Onboarding', expected_revision: 1 })).status, 200);
  const rev = await nora.post(`${base}/${commit.body.batch_id}/revert`, {});
  assert.equal(rev.status, 200);
  assert.equal(rev.body.removed, 1);
  assert.deepEqual(rev.body.kept.map((k: any) => [k.idea_id, k.reason]), [[edited.id, 'edited after import']]);
  assert.deepEqual((await nora.sql(`select legacy_id from ib.ideas where origin = 'import'`)).map((r: any) => r.legacy_id), ['leg-02']);
  const list = (await nora.get(base)).body;
  assert.equal(list[0].status, 'reverted');
});

test('imports cannot approve, change rights, or target another client', async () => {
  const nora = as('north');
  const base = `${C(fx.north.id)}/imports`;
  const withState = 'title,state,allowed_use\nA,ready,quote\n';
  const r = await nora.post(base, { kind: 'ideas', csv: withState });
  assert.equal(r.body.commit_token, null);
  assert.match(r.body.file_errors.join(' '), /"state" is not accepted/);
  assert.match(r.body.file_errors.join(' '), /"allowed_use" is not accepted/);
  const other = await nora.post(base, { kind: 'ideas', csv: `title,client\nA,${fx.south.id}\n` });
  assert.match(other.body.file_errors.join(' '), /names a different client/);
  // Mapping a forbidden column through `mapping` is refused too.
  const mapped = await nora.post(base, { kind: 'ideas', csv: 'title,Status\nA,approved\n', mapping: { Status: 'approved' } });
  assert.match(mapped.body.file_errors.join(' '), /not accepted/);
  // South cannot preview into North, and North's batches are invisible to South.
  assert.equal((await as('south').post(base, { kind: 'ideas', csv: 'title\nA\n' })).status, 404);
});

test('post import links ideas, validates dates and suggests links', async () => {
  const nora = as('north');
  const base = `${C(fx.north.id)}/imports`;
  await nora.sql(`update ib.ideas set legacy_id = 'leg-board' where id = $1`, [fx.ideas.board]);
  const csv = [
    'external_id,author,channel,status,published_at,url,text,idea_external_ids',
    'p-10,Casey,linkedin,published,2026-11-03T15:00:00Z,https://example.com/p10,Why board terms should end after budget season,leg-board',
    'p-11,Casey,linkedin,published,2026-11-04,,No time zone,',
    'p-12,Casey,linkedin,published,2026-11-05T15:00:00Z,,Renewal emails get opened but not acted on,',
    'post-01,Casey,linkedin,published,2026-09-10T14:00:00Z,,Already imported,',
  ].join('\n');
  const p = await nora.post(base, { kind: 'posts', csv });
  assert.equal(p.body.valid, 2);
  assert.equal(p.body.duplicates, 1);
  assert.match(p.body.errors[0].messages.join(' '), /time zone/);
  assert.ok(p.body.suggested_links.some((s: any) => s.post_external_id === 'p-12' && s.ideas.some((i: any) => i.id === fx.ideas.opens)));
  const c = await nora.post(base, { kind: 'posts', csv, dry_run: false, commit_token: p.body.commit_token });
  assert.equal(c.body.created, 2);
  const [link] = await nora.sql(`select count(*)::int as n from ib.post_ideas pi join ib.posts p on p.id = pi.post_id where p.external_id = 'p-10'`);
  assert.equal(link.n, 1);
  // Reverting removes the posts and their links.
  assert.equal((await nora.post(`${base}/${c.body.batch_id}/revert`, {})).status, 200);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.posts where external_id in ('p-10','p-12')`))[0].n, 0);
});

test('saved searches are private to their owner and store only valid filters', async () => {
  const nora = as('north');
  const base = `${C(fx.north.id)}/saved-searches`;
  const s = await nora.post(base, { name: 'Unused retention', filters: { query: 'renewal', pillars: ['Retention'], exclude_published_months: 6 } });
  assert.equal(s.status, 201);
  assert.equal(s.body.filters.query, 'renewal');
  assert.equal((await nora.post(base, { name: 'Bad', filters: { query: 'x', client_id: fx.south.id } })).status, 422);
  // Same name updates in place.
  await nora.post(base, { name: 'Unused retention', filters: { query: 'onboarding' } });
  const mine = (await nora.get(base)).body;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].filters.query, 'onboarding');
  // A viewer of the same client sees only their own; South sees nothing.
  assert.deepEqual((await as('viewer').get(base)).body, []);
  assert.equal((await as('south').get(base)).status, 404);
  assert.equal((await as('viewer').del(`${base}/${s.body.id}`)).status, 404);
  assert.equal((await nora.del(`${base}/${s.body.id}`)).status, 200);
});

test('shortlists record decisions and export one plan with blocked items listed', async () => {
  const nora = as('north');
  const base = `${C(fx.north.id)}/shortlists`;
  const { id: ready } = await setupIdea();
  const list = await nora.post(base, { name: 'January' });
  assert.equal(list.status, 201);
  const L = `${base}/${list.body.id}`;
  assert.equal((await nora.post(`${L}/items`, { idea_id: ready, decision: 'accepted' })).status, 200);
  assert.equal((await nora.post(`${L}/items`, { idea_id: fx.ideas.board })).status, 200);
  const calendar = (await nora.sql(`select id from ib.ideas where title like 'Give chapter leaders%'`))[0].id;
  assert.equal((await nora.post(`${L}/items`, { idea_id: calendar })).status, 200);
  assert.equal((await nora.post(`${L}/items`, { idea_id: fx.ideas.opens, decision: 'rejected' })).status, 422);   // reason required
  assert.equal((await nora.post(`${L}/items`, { idea_id: fx.ideas.opens, decision: 'rejected', reason: 'Used in September' })).status, 200);
  assert.equal((await nora.post(`${L}/items`, { idea_id: fx.ideas.pricing })).status, 404);   // South's idea

  const plan = await nora.post(`${L}/export`, {});
  assert.equal(plan.status, 200);
  assert.equal(plan.body.briefs, 2);
  assert.deepEqual(plan.body.blocked.map((b: any) => b.idea_id), [calendar]);
  assert.match(plan.body.markdown, /# Plan: January/);
  assert.match(plan.body.markdown, /Brief: Check onboarding before rewriting the renewal email/);
  assert.match(plan.body.markdown, /Brief: End board terms after the budget is set/);
  assert.ok(!plan.body.markdown.includes('Opens are not renewals'));
  assert.ok(!plan.body.markdown.includes('we checked which members had finished setup'));

  // Private to the owner.
  assert.deepEqual((await as('viewer').get(base)).body, []);
  assert.equal((await as('viewer').post(`${L}/items`, { idea_id: ready })).status, 404);
  assert.equal((await as('south').get(base)).status, 404);
  assert.equal((await nora.del(`${L}/items/${calendar}`)).status, 200);
});

test('artifact cards converted by the dry-run tool preview cleanly and load nothing until committed', async () => {
  const { execFileSync } = await import('node:child_process');
  const csv = execFileSync('python3', ['-B', '-c', `import sys, json; sys.path.insert(0, '../tools'); import cards_to_import_csv as m; rows, _ = m.convert(json.load(open('tests/fixtures/synthetic-artifact-cards.json'))); print(m.to_csv(rows), end='')`]).toString();
  const nora = as('north');
  const p = await nora.post(`${C(fx.north.id)}/imports`, { kind: 'ideas', filename: 'cards.csv', csv });
  assert.equal(p.status, 200);
  assert.deepEqual([p.body.valid, p.body.errors.length, p.body.file_errors.length], [1, 0, 0]);
  assert.equal(p.body.sample[0].completeness, 3);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.ideas where origin = 'import'`))[0].n, 0);
});
