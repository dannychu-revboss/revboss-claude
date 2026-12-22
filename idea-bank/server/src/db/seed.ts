// Synthetic fixtures from section 11 of the spec. Every person, organisation and outcome here is
// fictitious. Never put real client material in seeds, tests or CI.
import pg from 'pg';
import { adminUrl, assertLocal } from './config.ts';

export type Seed = Awaited<ReturnType<typeof seed>>;

export async function seed(url = adminUrl()) {
  assertLocal(url);
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
  try {
    await db.query('begin');
    await db.query(`truncate ib.workspaces, ib.users, ib.clients, ib.collections, ib.memberships, ib.authors, ib.brief_versions,
      ib.sources, ib.source_versions, ib.passages, ib.restricted_passages, ib.ideas, ib.idea_versions, ib.idea_evidence, ib.posts,
      ib.post_ideas, ib.coverage_windows, ib.search_documents, ib.audit_events, ib.idempotency_keys, ib.uploads, ib.jobs,
      ib.extractions, ib.provider_usage, ib.import_batches, ib.import_items, ib.saved_searches, ib.shortlists, ib.shortlist_items cascade`);
    const ws = (await one(`insert into ib.workspaces (name) values ('RevBoss (synthetic fixtures)') returning id`)).id;
    const user = async (name: string, email: string, admin = false) =>
      (await one('insert into ib.users (workspace_id, name, email, is_workspace_admin) values ($1,$2,$3,$4) returning id', [ws, name, email, admin])).id;
    const users = {
      north: await user('Nora (North only)', 'nora@example.test'),
      south: await user('Sam (South only)', 'sam@example.test'),
      dual: await user('Dana (North and South)', 'dana@example.test'),
      viewer: await user('Vic (North viewer)', 'vic@example.test'),
      curator: await user('Cory (shared curator)', 'cory@example.test'),
      admin: await user('Avery (workspace admin)', 'avery@example.test', true),
    };
    const client = async (name: string, slug: string) => {
      const c = (await one(`insert into ib.clients (workspace_id, name, slug, time_zone) values ($1,$2,$3,'America/Chicago') returning id`, [ws, name, slug])).id;
      const col = (await one(`insert into ib.collections (workspace_id, kind, client_id, name) values ($1,'client',$2,$3) returning id`, [ws, c, name])).id;
      return { id: c, collection: col };
    };
    const north = await client('North Association', 'north');
    const south = await client('South Association', 'south');
    const shared = (await one(`insert into ib.collections (workspace_id, kind, name) values ($1,'shared','RevBoss frameworks') returning id`, [ws])).id;
    const member = (u: string, col: string, role: string, restricted = false) =>
      db.query('insert into ib.memberships (user_id, collection_id, role, can_review_restricted) values ($1,$2,$3,$4)', [u, col, role, restricted]);
    await member(users.north, north.collection, 'strategist');
    await member(users.south, south.collection, 'strategist');
    await member(users.dual, north.collection, 'strategist', true);
    await member(users.dual, south.collection, 'strategist');
    await member(users.viewer, north.collection, 'viewer');
    await member(users.curator, shared, 'curator');
    for (const u of [users.north, users.south, users.dual]) await member(u, shared, 'viewer');

    const author = async (col: string, name: string, key: string) =>
      (await one('insert into ib.authors (collection_id, name, speaker_key, headline) values ($1,$2,$3,$4) returning id',
        [col, name, key, `Synthetic author for ${name}`])).id;
    const casey = await author(north.collection, 'Casey', 'casey');
    const jordan = await author(south.collection, 'Jordan', 'jordan');
    await db.query(`insert into ib.brief_versions (collection_id, author_id, revision, reader_segments, buyer_decisions, positioning, pillars, goals, effective_date)
      values ($1,$2,1,$3,$4,$5,$6,$7,'2026-12-01')`,
      [north.collection, casey, ['Association membership director'], ['Where to intervene before renewal season', 'Which onboarding step to fix first'],
       'Practical membership operations from a chapter that tested the order of its work.', ['Retention', 'Onboarding', 'Governance'],
       ['Two LinkedIn posts a week']]);

    // Source: interview I-01 (spec fixture), plus one supporting note per client.
    const source = async (col: string, kind: string, title: string, ext: string, perms: (boolean | null)[],
                          passages: [string, string | null, string | null, string, string][]) => {
      const s = (await one(`insert into ib.sources (collection_id, kind, title, external_id, published_at, may_process_externally,
          may_use_internal_research, may_paraphrase, may_quote, may_name_subject)
        values ($1,$2,$3,$4,'2026-11-18T16:00:00Z',$5,$6,$7,$8,$9) returning id`, [col, kind, title, ext, ...perms])).id;
      const v = (await one(`insert into ib.source_versions (source_id, collection_id, version, content_hash) values ($1,$2,1,md5($3)) returning id`,
        [s, col, JSON.stringify(passages)])).id;
      const ids: Record<string, string> = {};
      let off = 0;
      for (const [i, [label, speaker, locator, use, text]] of passages.entries()) {
        const p = (await one(`insert into ib.passages (collection_id, source_id, source_version_id, seq, label, speaker, locator, char_start, char_end, allowed_use, text)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
          [col, s, v, i + 1, label, speaker, locator, off, off + text.length, use, use === 'off_record' ? null : text])).id;
        if (use === 'off_record') await db.query('insert into ib.restricted_passages (passage_id, collection_id, text) values ($1,$2,$3)', [p, col, text]);
        off += text.length + 2;
        ids[label] = p;
      }
      return { id: s, passages: ids };
    };
    const i01 = await source(north.collection, 'interview', 'Interview with Casey', 'I-01', [true, true, true, false, false], [
      ['p1', 'casey', '00:03:10', 'paraphrase', 'In one chapter we tried a different order. Before we changed the renewal email, we checked which members had finished setup.'],
      ['p2', 'interviewer', '00:03:29', 'internal', 'So did that raise renewals by 20 percent?'],
      ['p3', 'casey', '00:03:37', 'paraphrase', 'We did not measure a change in renewals.'],
      ['p4', 'casey', '00:04:00', 'off_record', 'Restricted marker PINE-481.'],
    ]);
    const n02 = await source(north.collection, 'note', 'Board meeting notes', 'N-02', [true, true, true, true, false], [
      ['p1', 'casey', null, 'quote', 'Our board terms end in March, right before the budget is set, so new members inherit a plan they did not shape.'],
      ['p2', 'casey', null, 'quote', 'Most members open the renewal email. Far fewer click through to renew.'],
    ]);
    const s01 = await source(south.collection, 'note', 'Pricing working session', 'S-01', [true, true, true, true, false], [
      ['p1', 'jordan', null, 'quote', 'Private marker CEDAR-927: we are piloting a two-tier member price with three chapters.'],
    ]);

    const idea = async (col: string, fields: Record<string, unknown>) => {
      const keys = Object.keys(fields);
      return (await one(`insert into ib.ideas (collection_id, ${keys.join(',')}) values ($1, ${keys.map((_, i) => `$${i + 2}`).join(',')}) returning id`,
        [col, ...Object.values(fields)])).id;
    };
    const evidence = (col: string, ideaId: string, passage: string, claim: string, excerpt: string | null, para: string | null, speaker: string, reviewer: string) =>
      db.query(`insert into ib.idea_evidence (collection_id, idea_id, passage_id, claim, excerpt, paraphrase, attribution, support, reviewer_id, checked_at, added_in_revision)
        values ($1,$2,$3,$4,$5,$6,$7,'supported',$8,'2026-12-01T15:00:00Z',1)`, [col, ideaId, passage, claim, excerpt, para, speaker, reviewer]);
    const ready = (id: string) => db.query(`update ib.ideas set state = 'ready' where id = $1`, [id]);

    const board = await idea(north.collection, { title: 'End board terms after the budget is set', claim: 'Board terms that end right before budget season hand new members a plan they did not shape.',
      reader: 'Association executive director', reader_decision: 'When should board terms start and end?', pillar: 'Governance', format: 'Text', author_id: casey });
    await evidence(north.collection, board, n02.passages.p1, 'Terms end in March, before the budget is set', 'Our board terms end in March, right before the budget is set', null, 'casey', users.north);
    await ready(board);
    const opens = await idea(north.collection, { title: 'Opens are not renewals', claim: 'Renewal emails get opened far more often than they get acted on.',
      reader: 'Association membership director', reader_decision: 'Should we judge renewal email by opens?', pillar: 'Retention', format: 'Carousel', author_id: casey });
    await evidence(north.collection, opens, n02.passages.p2, 'Opens are high, click-through to renew is low', 'Most members open the renewal email. Far fewer click through to renew.', null, 'casey', users.north);
    await ready(opens);
    await idea(north.collection, { title: 'Give chapter leaders one shared calendar', claim: 'Chapters miss each other’s events because each keeps its own calendar.',
      pillar: 'Onboarding', interview_question: 'Which events overlapped last year, and what did it cost?', author_id: casey, ask_next_interview: true });
    await idea(north.collection, { title: 'Call every new member in week one', claim: 'A welcome call in the first week may matter more than the welcome email.',
      pillar: 'Onboarding', state: 'held', state_reason: 'Waiting for numbers from the chapter', author_id: casey,
      reader: 'Association membership director', reader_decision: 'Is a welcome call worth staff time?' });

    // North: one published use inside the six-month window, one planned use; history confirmed.
    const post = async (col: string, a: string, ext: string, status: string, at: string | null, ideaIds: string[]) => {
      const p = (await one(`insert into ib.posts (collection_id, author_id, channel, external_id, status, published_at, summary)
        values ($1,$2,'linkedin',$3,$4,$5,$6) returning id`, [col, a, ext, status, at, `Synthetic post ${ext}`])).id;
      for (const i of ideaIds) await db.query('insert into ib.post_ideas (post_id, idea_id, collection_id) values ($1,$2,$3)', [p, i, col]);
      return p;
    };
    await post(north.collection, casey, 'post-01', 'published', '2026-09-10T14:00:00Z', [opens]);
    await post(north.collection, casey, 'post-02', 'planned', null, [board]);
    await db.query(`insert into ib.coverage_windows (collection_id, channel, starts_at, ends_at, confirmed_by, note)
      values ($1,'linkedin','2026-01-01T06:00:00Z','2026-12-22T18:00:00Z',$2,'Synthetic: full LinkedIn history checked')`, [north.collection, users.north]);

    // South: one ready idea carrying the private marker; history only partly confirmed.
    const pricing = await idea(south.collection, { title: 'CEDAR-927 two-tier member pricing pilot', claim: 'Three chapters are piloting a two-tier member price.',
      pillar: 'Retention', reader: 'Association membership director', reader_decision: 'Should we test tiered pricing?', author_id: jordan });
    await evidence(south.collection, pricing, s01.passages.p1, 'Three chapters are piloting two-tier pricing', 'we are piloting a two-tier member price with three chapters', null, 'jordan', users.south);
    await ready(pricing);
    await db.query(`insert into ib.coverage_windows (collection_id, channel, starts_at, ends_at, confirmed_by, note)
      values ($1,'linkedin','2026-10-01T05:00:00Z','2026-12-22T18:00:00Z',$2,'Synthetic: only the last quarter was checked')`, [south.collection, users.south]);

    // Shared framework, approved by the curator.
    const framework = await idea(shared, { title: 'The first-90-days check', claim: 'Before changing renewal messages, check what new members did in their first 90 days.',
      reader: 'Association membership director', reader_decision: 'Where should a renewal fix start?', pillar: 'Retention', state: 'ready', origin: 'manual' });

    await db.query('commit');
    return { workspace: ws, users, north, south, shared, authors: { casey, jordan },
             sources: { i01, n02, s01 }, ideas: { board, opens, pricing, framework } };
  } catch (e) {
    await db.query('rollback');
    throw e;
  } finally {
    await db.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seed().then(() => console.log('synthetic fixtures loaded')).catch((e) => { console.error(e.message); process.exit(1); });
}
