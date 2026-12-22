// Milestone 2 failure handling: retries, permanent failures, crashed workers, blocked live mode,
// budget, and revocation while a job is running (spec test 10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFixtures, as, fx, C, drain, claimNext, key, setupIdea } from './helpers.ts';
import { setExtractorForTests } from '../src/service/intake.ts';
import { fixtureExtract } from '../src/providers/extractor.ts';

useFixtures();

const later = (s: number) => new Date(Date.now() + s * 1000);

async function noteWith(text: string) {
  const r = await as('north').post(`${C(fx.north.id)}/sources`, {
    kind: 'note', title: `Note ${text.slice(0, 20)}`, extract: true, default_use: 'paraphrase', permissions: { may_paraphrase: true, may_process_externally: true },
    text: `Casey: ${text}`,
  }, { 'idempotency-key': key() });
  assert.equal(r.status, 202);
  return r.body.job_id as string;
}
const job = async (id: string) => (await as('north').get(`${C(fx.north.id)}/jobs/${id}`)).body;

test('transient failures back off and retry up to three attempts, then can be retried by hand', async () => {
  const id = await noteWith('FIXTURE:TIMEOUT while talking about renewals');
  await drain();
  let j = await job(id);
  assert.equal(j.status, 'queued');
  assert.equal(j.attempt, 1);
  assert.match(j.error, /timed out/);
  assert.ok(new Date(j.run_after) > new Date(), 'backoff pushes the next attempt later');
  await drain();                                   // not due yet: nothing happens
  assert.equal((await job(id)).attempt, 1);
  await drain(later(60));
  await drain(later(600));
  j = await job(id);
  assert.equal(j.status, 'failed');
  assert.equal(j.attempt, 3);
  assert.equal(j.can_retry, true);
  const r = await as('north').post(`${C(fx.north.id)}/jobs/${id}/retry`, {});
  assert.equal(r.status, 200);
  assert.equal((await job(id)).status, 'queued');
  assert.equal((await as('viewer').post(`${C(fx.north.id)}/jobs/${id}/retry`, {})).status, 403);
});

test('a rate limit waits at least Retry-After, then succeeds', async () => {
  const id = await noteWith('FIXTURE:RATE_LIMIT_ONCE and nothing else');
  await drain();
  const j = await job(id);
  assert.equal(j.status, 'queued');
  assert.ok(new Date(j.run_after).getTime() - Date.now() >= 25_000, 'waits for Retry-After (30 s)');
  await drain(later(20));
  assert.equal((await job(id)).status, 'queued');
  await drain(later(120));
  assert.equal((await job(id)).status, 'succeeded');
});

test('malformed output, errors inside a 200 and refusals save nothing', async () => {
  for (const [marker, final, attempts] of [['FIXTURE:MALFORMED', 'failed', 3], ['FIXTURE:TOOL_ERROR', 'failed', 3], ['FIXTURE:REFUSAL', 'failed', 1]] as const) {
    const id = await noteWith(`${marker} sample`);
    for (const s of [0, 60, 600]) await drain(later(s));
    const j = await job(id);
    assert.equal(j.status, final, marker);
    assert.equal(j.attempt, attempts, marker);
    if (marker === 'FIXTURE:REFUSAL') { assert.equal(j.error_kind, 'permanent'); assert.equal(j.can_retry, false); }
  }
  const [{ n }] = await as('north').sql(`select count(*)::int as n from ib.ideas where origin = 'extraction'`);
  assert.equal(n, 0);
  assert.equal((await as('north').sql(`select count(*)::int as n from ib.extractions`))[0].n, 0);
});

test('a crashed worker’s job is picked up after its lease expires, without duplicates', async () => {
  const nora = as('north');
  await nora.post(`${C(fx.north.id)}/sources/${fx.sources.i01.id}/extract`, {});
  const crashed = await claimNext();               // claimed, then the worker "dies"
  assert.ok(crashed);
  assert.deepEqual(await drain(), []);             // still leased
  const done = await drain(later(200));            // lease (120 s) expired
  assert.equal(done.length, 1);
  assert.equal(done[0].status, 'succeeded');
  const j = await job(crashed!.id);
  assert.equal(j.attempt, 2);
  const [{ n }] = await nora.sql(`select count(*)::int as n from ib.ideas where origin = 'extraction'`);
  assert.equal(n, 1);
});

test('live mode without a key, budget or processing right is blocked before anything is sent', async () => {
  const env = { ...process.env };
  let calls = 0;
  setExtractorForTests('live', async () => { calls++; throw new Error('must not be called'); });
  try {
    const id = await noteWith('Plain note about renewals');   // queued in fixture mode, run in live mode
    process.env.PROVIDER_MODE = 'live';
    process.env.FIXED_NOW = '2026-12-22T18:00:00Z';
    delete process.env.ANTHROPIC_API_KEY;
    await drain();
    let j = await job(id);
    assert.equal(j.status, 'failed');
    assert.equal(j.error_kind, 'blocked');
    assert.match(j.error, /not configured/);

    process.env.ANTHROPIC_API_KEY = 'test-placeholder';
    process.env.ANTHROPIC_MODEL = 'test-model';
    process.env.ANTHROPIC_INPUT_USD_PER_MTOK = '4';
    process.env.ANTHROPIC_OUTPUT_USD_PER_MTOK = '20';
    process.env.CLIENT_MONTHLY_PROVIDER_BUDGET_USD = '0';
    assert.equal(j.can_retry, true);    // blocked: retry once the cause is fixed
    assert.equal((await as('north').post(`${C(fx.north.id)}/jobs/${id}/retry`, {})).status, 200);
    await drain();
    j = await job(id);
    assert.equal(j.error_kind, 'blocked');
    assert.match(j.error, /No provider budget/);

    // A source not cleared for outside processing is blocked even with a budget.
    process.env.CLIENT_MONTHLY_PROVIDER_BUDGET_USD = '5';
    const un = await as('north').post(`${C(fx.north.id)}/sources`, {
      kind: 'note', title: 'Uncleared note', extract: true, default_use: 'paraphrase', permissions: { may_paraphrase: true },
      text: 'Casey: we never cleared this for outside tools.' }, { 'idempotency-key': key() });
    await drain();
    j = await job(un.body.job_id);
    assert.equal(j.error_kind, 'blocked');
    assert.match(j.error, /not cleared for processing/);
    assert.equal(calls, 0);
    assert.equal((await as('north').sql('select count(*)::int as n from ib.provider_usage'))[0].n, 0);

    // A cleared source with a key and a budget reaches the (stubbed) provider once. A failed
    // call may still have been billed, so its estimate stays counted against the budget.
    const ok = await as('north').post(`${C(fx.north.id)}/sources/${fx.sources.i01.id}/extract`, {});
    await drain();
    assert.equal(calls, 1);
    assert.equal((await job(ok.body.job_id)).status, 'queued');
    const usage = await as('north').sql('select status, actual_usd, estimated_usd::float as est from ib.provider_usage');
    assert.equal(usage.length, 1);
    assert.equal(usage[0].status, 'settled');
    assert.equal(usage[0].actual_usd, null);
    assert.ok(usage[0].est > 0 && usage[0].est < 5);
  } finally {
    process.env = env;
    setExtractorForTests('live', fixtureExtract);
  }
});

test('revoking a source while a job runs discards the late result and blocks briefs (spec test 10)', async () => {
  const nora = as('north');
  const { id: ideaId } = await setupIdea();
  assert.equal((await nora.post(`${C(fx.north.id)}/ideas/${ideaId}/brief`, {})).status, 200);

  let revoked: any = null;
  setExtractorForTests('fixture', async (input) => {
    const out = await fixtureExtract(input);
    revoked = await nora.post(`${C(fx.north.id)}/sources/${fx.sources.i01.id}/revoke`, { reason: 'Interviewee withdrew consent' });
    return out;
  });
  try {
    const r = await nora.post(`${C(fx.north.id)}/sources/${fx.sources.i01.id}/extract`, {});
    await drain();
    const j = await job(r.body.job_id);
    assert.equal(j.status, 'cancelled');
  } finally { setExtractorForTests('fixture', fixtureExtract); }

  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body.held_idea_ids, [ideaId]);
  assert.equal(revoked.body.cancelled_jobs, 1);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.ideas where origin = 'extraction'`))[0].n, 0);
  assert.equal((await nora.sql(`select count(*)::int as n from ib.extractions`))[0].n, 0);

  const brief = await nora.post(`${C(fx.north.id)}/ideas/${ideaId}/brief`, {});
  assert.equal(brief.status, 409);
  assert.equal(brief.body.error.code, 'brief_blocked');
  // Source text is gone; evidence keeps only a withheld marker.
  const [p] = await nora.sql(`select count(*) filter (where text is not null)::int as kept from ib.passages where source_id = $1`, [fx.sources.i01.id]);
  assert.equal(p.kept, 0);
  const [rp] = await nora.sql(`select count(*)::int as n from ib.restricted_passages`);
  assert.equal(rp.n, 0);
  const trace = await nora.get(`${C(fx.north.id)}/ideas/${ideaId}/trace`);
  assert.ok(!JSON.stringify(trace.body).includes('finished setup'));
  // A revoked source is no longer visible, so a new extraction request finds nothing.
  assert.equal((await nora.post(`${C(fx.north.id)}/sources/${fx.sources.i01.id}/extract`, {})).status, 404);
  // Viewers and other clients cannot revoke.
  assert.equal((await as('viewer').post(`${C(fx.north.id)}/sources/${fx.sources.n02.id}/revoke`, { reason: 'x' })).status, 403);
  assert.equal((await as('south').post(`${C(fx.north.id)}/sources/${fx.sources.n02.id}/revoke`, { reason: 'x' })).status, 404);
  assert.equal((await as('south').post(`${C(fx.south.id)}/sources/${fx.sources.n02.id}/revoke`, { reason: 'x' })).status, 404);
});
