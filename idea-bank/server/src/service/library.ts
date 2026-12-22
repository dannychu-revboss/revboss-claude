// Source revocation, saved searches and shortlists (private to their owner), and the shortlist
// PLAN export: one Markdown document with a brief per ready item and the reason for each blocked one.
import { AppError, conflict, invalid, notFound } from './errors.ts';
import * as S from './schemas.ts';
import { audit, requireClient, requireEdit, run, type Ctx } from './core.ts';
import { briefFor } from './brief.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: string) => { if (!UUID.test(v)) throw notFound(); return v; };

// ------------------------------------------------------------------ revocation
export async function revokeSource(ctx: Ctx, clientId: string, sourceId: string, body: unknown) {
  const { reason } = S.parse(S.RevokeInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const { rows: [s] } = await db.query('select id from ib.sources where id = $1 and collection_id = $2', [id(sourceId), client.collection_id]);
    if (!s) throw notFound();
    const { rows: [r] } = await db.query('select ib_private.revoke_source($1, $2) as r', [sourceId, reason]);
    return { ...r.r, note: 'Briefs copied before revocation cannot be recalled.' };
  });
}

// ------------------------------------------------------------------ saved searches
export async function listSavedSearches(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select id, name, author_id, filters, filter_version, updated_at from ib.saved_searches
        where collection_id = $1 and owner_id = auth.uid() order by name`, [client.collection_id]);
    return rows;
  });
}

export async function saveSearch(ctx: Ctx, clientId: string, body: unknown) {
  const input = S.parse(S.SavedSearchInput, body);
  // Store only filters the search contract accepts, so a saved search cannot carry anything else.
  const { cursor: _c, limit: _l, ...filters } = S.parse(S.SearchInput, input.filters);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows: [r] } = await db.query(
      `insert into ib.saved_searches (collection_id, owner_id, author_id, name, filters) values ($1, auth.uid(), $2, $3, $4)
       on conflict (owner_id, collection_id, name) do update set filters = excluded.filters, author_id = excluded.author_id, updated_at = $5
       returning id, name, author_id, filters, filter_version`,
      [client.collection_id, input.author_id ?? null, input.name, JSON.stringify(filters), ctx.now]);
    return r;
  });
}

export async function deleteSavedSearch(ctx: Ctx, clientId: string, searchId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rowCount } = await db.query('delete from ib.saved_searches where id = $1 and collection_id = $2 and owner_id = auth.uid()',
      [id(searchId), client.collection_id]);
    if (!rowCount) throw notFound();
    return { removed: true };
  });
}

// ------------------------------------------------------------------ shortlists
export async function listShortlists(ctx: Ctx, clientId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows } = await db.query(
      `select l.id, l.name, l.created_at,
              coalesce((select jsonb_agg(jsonb_build_object('idea_id', i.id, 'title', i.title, 'state', i.state,
                          'decision', it.decision, 'reason', it.reason) order by it.added_at)
                  from ib.shortlist_items it join ib.ideas i on i.id = it.idea_id where it.shortlist_id = l.id), '[]') as items
         from ib.shortlists l where l.collection_id = $1 and l.owner_id = auth.uid() order by l.created_at`, [client.collection_id]);
    return rows;
  });
}

export async function createShortlist(ctx: Ctx, clientId: string, body: unknown) {
  const { name } = S.parse(S.ShortlistInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const { rows: [r] } = await db.query(
      `insert into ib.shortlists (collection_id, owner_id, name) values ($1, auth.uid(), $2) returning id, name`, [client.collection_id, name]);
    return r;
  });
}

async function ownShortlist(db: any, collectionId: string, listId: string) {
  const { rows: [l] } = await db.query('select id, name from ib.shortlists where id = $1 and collection_id = $2 and owner_id = auth.uid()',
    [id(listId), collectionId]);
  if (!l) throw notFound();
  return l;
}

export async function setShortlistItem(ctx: Ctx, clientId: string, listId: string, body: unknown) {
  const input = S.parse(S.ShortlistItemInput, body);
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await ownShortlist(db, client.collection_id, listId);
    const { rows: [idea] } = await db.query('select id from ib.ideas where id = $1 and collection_id = $2', [input.idea_id, client.collection_id]);
    if (!idea) throw notFound();
    if (['held', 'rejected'].includes(input.decision) && !input.reason) throw invalid('Give a reason for holding or rejecting');
    const { rows: [r] } = await db.query(
      `insert into ib.shortlist_items (shortlist_id, idea_id, collection_id, decision, reason) values ($1,$2,$3,$4,$5)
       on conflict (shortlist_id, idea_id) do update set decision = excluded.decision, reason = excluded.reason
       returning idea_id, decision, reason`, [listId, input.idea_id, client.collection_id, input.decision, input.reason ?? null]);
    return r;
  });
}

export async function removeShortlistItem(ctx: Ctx, clientId: string, listId: string, ideaId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await ownShortlist(db, client.collection_id, listId);
    const { rowCount } = await db.query('delete from ib.shortlist_items where shortlist_id = $1 and idea_id = $2', [listId, id(ideaId)]);
    if (!rowCount) throw notFound();
    return { removed: true };
  });
}

// Export the shortlist as one plan. Editors only; every brief rechecks rights as it is built.
export async function exportShortlist(ctx: Ctx, clientId: string, listId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    await requireEdit(db, client.collection_id);
    const list = await ownShortlist(db, client.collection_id, listId);
    const { rows: items } = await db.query(
      `select it.idea_id, it.decision, it.reason, i.title from ib.shortlist_items it join ib.ideas i on i.id = it.idea_id
        where it.shortlist_id = $1 and it.decision in ('shortlisted', 'accepted') order by it.added_at`, [listId]);
    if (!items.length) throw conflict('empty', 'Add ideas to the shortlist first');
    const briefs: string[] = [];
    const blocked: { idea_id: string; title: string; problems: string[] }[] = [];
    for (const it of items) {
      await db.query('savepoint b');
      try {
        briefs.push((await briefFor(db, ctx, client, it.idea_id)).markdown);
        await db.query('release savepoint b');
      } catch (e) {
        await db.query('rollback to savepoint b');
        if (e instanceof AppError && e.code === 'brief_blocked') {
          blocked.push({ idea_id: it.idea_id, title: it.title, problems: (e.details as { problems: string[] }).problems });
        } else throw e;
      }
    }
    const md = [`# Plan: ${list.name}`, '', `${briefs.length} brief${briefs.length === 1 ? '' : 's'} ready to draft.`,
      blocked.length ? `${blocked.length} item${blocked.length === 1 ? ' is' : 's are'} blocked and left out:` : '',
      ...blocked.map((b) => `- ${b.title}: ${b.problems.join(' ')}`), '', ...briefs.map((b) => `${b}\n\n---\n`)]
      .filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
    await audit(db, ctx, client.collection_id, 'plan_exported', 'shortlist', listId, { briefs: briefs.length, blocked: blocked.length });
    return { shortlist_id: listId, markdown: md, briefs: briefs.length, blocked };
  });
}
