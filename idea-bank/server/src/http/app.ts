// HTTP API. Identity comes only from the signed session; the client id in the URL is never
// proof of access (every service call re-resolves it under row-level security).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { asAdmin } from '../db/pool.ts';
import { authMode, now, providerMode, fixedNow } from '../db/config.ts';
import { AppError } from '../service/errors.ts';
import * as core from '../service/core.ts';
import { search } from '../service/search.ts';
import { brief, trace } from '../service/brief.ts';
import { makeSession, readSession } from './session.ts';
import * as intake from '../service/intake.ts';
import * as lib from '../service/library.ts';
import * as imports from '../service/imports.ts';
import { kickWorker } from '../service/jobs.ts';

type Env = { Variables: { uid: string } };
const COOKIE = 'ib_session';

export function createApp() {
  const app = new Hono<Env>();
  const hits = new Map<string, { n: number; t: number }>();

  app.use('*', async (c, next) => {
    const t0 = Date.now();
    await next();
    // Pick up jobs queued by a write once its transaction has committed.
    if (c.req.method !== 'GET' && c.res.status < 300) kickWorker();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
    // Ids and status only: never bodies or source text.
    if (process.env.NODE_ENV !== 'test') console.log(`${c.req.method} ${c.req.path} ${c.res.status} ${Date.now() - t0}ms`);
  });

  app.onError((e, c) => {
    if (e instanceof AppError) return c.json({ error: { code: e.code, message: e.message, details: e.details } }, e.status as 400);
    console.error('unhandled', (e as Error).name);
    return c.json({ error: { code: 'internal', message: 'Something went wrong' } }, 500);
  });

  // Static UI.
  const pub = join(import.meta.dirname, '../../public');
  const file = (name: string, type: string) => (c: Context) => {
    c.header('Content-Type', type);
    c.header('Cache-Control', 'no-store');
    return c.body(readFileSync(join(pub, name)));
  };
  app.get('/', file('index.html', 'text/html; charset=utf-8'));
  app.get('/app.js', file('app.js', 'text/javascript; charset=utf-8'));
  app.get('/app.css', file('app.css', 'text/css; charset=utf-8'));

  app.get('/api/health', (c) => c.json({ ok: true, provider_mode: providerMode(), auth_mode: authMode(),
    frozen_clock: fixedNow()?.toISOString() ?? null }));

  // Fixture sign-in: pick a seeded synthetic user. Disabled outside fixture mode.
  app.get('/api/dev/users', async (c) => {
    if (authMode() !== 'fixture') throw new AppError(404, 'not_found', 'Not found');
    const users = await asAdmin(async (db) => (await db.query(`select u.id, u.name, u.email from ib.users u
      order by not exists (select 1 from ib.memberships m join ib.collections c on c.id = m.collection_id where m.user_id = u.id and c.kind = 'client'), u.name`)).rows);
    return c.json(users);
  });
  app.post('/api/dev/session', async (c) => {
    if (authMode() !== 'fixture') throw new AppError(404, 'not_found', 'Not found');
    const { user_id } = await body(c);
    const ok = typeof user_id === 'string' && await asAdmin(async (db) =>
      (await db.query('select 1 from ib.users where id::text = $1', [user_id])).rowCount === 1);
    if (!ok) throw new AppError(404, 'not_found', 'Not found');
    setCookie(c, COOKIE, makeSession(user_id), { httpOnly: true, sameSite: 'Strict', path: '/', secure: process.env.COOKIE_SECURE === '1' });
    return c.json({ ok: true });
  });
  app.post('/api/session/logout', (c) => { deleteCookie(c, COOKIE, { path: '/' }); return c.json({ ok: true }); });

  app.use('/api/*', bodyLimit({ maxSize: 36 * 1024 * 1024,
    onError: () => { throw new AppError(413, 'too_large', 'Uploads are limited to 25 MB'); } }));

  // Everything else under /api requires a session, JSON bodies and a same-origin request.
  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/dev/') || c.req.path === '/api/health' || c.req.path === '/api/session/logout') return next();
    const uid = readSession(getCookie(c, COOKIE));
    if (!uid) throw new AppError(401, 'unauthenticated', 'Sign in first');
    if (c.req.method !== 'GET') {
      // Bodies must be JSON (a cross-site form cannot send that without a CORS preflight).
      const ct = c.req.header('content-type');
      if ((c.req.method !== 'DELETE' || ct) && !(ct ?? '').startsWith('application/json')) throw new AppError(415, 'unsupported', 'Send JSON');
      const origin = c.req.header('origin');
      if (origin && new URL(origin).host !== c.req.header('host')) throw new AppError(403, 'forbidden', 'Cross-site request refused');
    }
    const t = Math.floor(Date.now() / 60000), h = hits.get(uid);
    if (h && h.t === t && ++h.n > 600) throw new AppError(429, 'rate_limited', 'Too many requests. Try again in a minute.');
    if (!h || h.t !== t) hits.set(uid, { n: 1, t });
    c.set('uid', uid);
    await next();
  });

  const ctx = (c: Context<Env>): core.Ctx => ({ userId: c.get('uid'), now: now() });
  const p = (c: Context<Env>, k: string) => c.req.param(k) ?? '';

  app.get('/api/me', async (c) => c.json(await core.me(ctx(c))));
  const C = '/api/clients/:cid';
  app.get(C, async (c) => c.json(await core.clientOverview(ctx(c), p(c, 'cid'))));
  app.post(`${C}/authors`, async (c) => c.json(await core.createAuthor(ctx(c), p(c, 'cid'), await body(c)), 201));
  app.post(`${C}/authors/:aid/briefs`, async (c) => c.json(await core.createBrief(ctx(c), p(c, 'cid'), p(c, 'aid'), await body(c)), 201));

  app.get(`${C}/sources`, async (c) => c.json(await core.listSources(ctx(c), p(c, 'cid'))));
  app.post(`${C}/sources`, async (c) => {
    const b = await body(c);
    if (b && typeof b === 'object' && 'file' in b) {
      return c.json(await intake.uploadSource(ctx(c), p(c, 'cid'), b, c.req.header('idempotency-key')), 202);
    }
    const r = await core.createSource(ctx(c), p(c, 'cid'), b, c.req.header('idempotency-key'));
    return c.json(r, r.job_id && !r.replayed ? 202 : r.created && !r.replayed ? 201 : 200);
  });
  app.post(`${C}/sources/:sid/revoke`, async (c) => c.json(await lib.revokeSource(ctx(c), p(c, 'cid'), p(c, 'sid'), await body(c))));
  app.post(`${C}/sources/:sid/extract`, async (c) => c.json(await intake.requestExtraction(ctx(c), p(c, 'cid'), p(c, 'sid')), 202));
  app.get(`${C}/jobs`, async (c) => c.json(await intake.listJobs(ctx(c), p(c, 'cid'))));
  app.get(`${C}/jobs/:jid`, async (c) => c.json(await intake.getJob(ctx(c), p(c, 'cid'), p(c, 'jid'))));
  app.post(`${C}/jobs/:jid/retry`, async (c) => c.json(await intake.retryJob(ctx(c), p(c, 'cid'), p(c, 'jid'))));
  app.get(`${C}/inbox`, async (c) => c.json(await intake.inbox(ctx(c), p(c, 'cid'))));

  app.get(`${C}/imports`, async (c) => c.json(await imports.listImports(ctx(c), p(c, 'cid'))));
  app.get(`${C}/imports/templates/:kind`, async (c) => {
    await core.clientOverview(ctx(c), p(c, 'cid'));   // access check
    const kind = p(c, 'kind').replace(/\.csv$/, '') as keyof typeof imports.TEMPLATES;
    if (!imports.TEMPLATES[kind]) throw new AppError(404, 'not_found', 'Not found');
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${kind}-template.csv"`);
    return c.body(imports.TEMPLATES[kind]);
  });
  app.post(`${C}/imports`, async (c) => c.json(await imports.runImport(ctx(c), p(c, 'cid'), await body(c))));
  app.post(`${C}/imports/:bid/revert`, async (c) => c.json(await imports.revertImport(ctx(c), p(c, 'cid'), p(c, 'bid'))));

  app.get(`${C}/saved-searches`, async (c) => c.json(await lib.listSavedSearches(ctx(c), p(c, 'cid'))));
  app.post(`${C}/saved-searches`, async (c) => c.json(await lib.saveSearch(ctx(c), p(c, 'cid'), await body(c)), 201));
  app.delete(`${C}/saved-searches/:sid`, async (c) => c.json(await lib.deleteSavedSearch(ctx(c), p(c, 'cid'), p(c, 'sid'))));
  app.get(`${C}/shortlists`, async (c) => c.json(await lib.listShortlists(ctx(c), p(c, 'cid'))));
  app.post(`${C}/shortlists`, async (c) => c.json(await lib.createShortlist(ctx(c), p(c, 'cid'), await body(c)), 201));
  app.post(`${C}/shortlists/:lid/items`, async (c) => c.json(await lib.setShortlistItem(ctx(c), p(c, 'cid'), p(c, 'lid'), await body(c))));
  app.delete(`${C}/shortlists/:lid/items/:iid`, async (c) => c.json(await lib.removeShortlistItem(ctx(c), p(c, 'cid'), p(c, 'lid'), p(c, 'iid'))));
  app.post(`${C}/shortlists/:lid/export`, async (c) => c.json(await lib.exportShortlist(ctx(c), p(c, 'cid'), p(c, 'lid'))));
  app.get(`${C}/sources/:sid`, async (c) => c.json(await core.getSource(ctx(c), p(c, 'cid'), p(c, 'sid'))));
  app.get(`${C}/passages/:pid/restricted`, async (c) => c.json(await core.getRestrictedPassage(ctx(c), p(c, 'cid'), p(c, 'pid'))));

  app.post(`${C}/search`, async (c) => c.json(await search(ctx(c), p(c, 'cid'), await body(c))));
  app.post(`${C}/ideas`, async (c) => c.json(await core.createIdea(ctx(c), p(c, 'cid'), await body(c)), 201));
  app.get(`${C}/ideas/:id`, async (c) => c.json(await core.getIdea(ctx(c), p(c, 'cid'), p(c, 'id'))));
  app.patch(`${C}/ideas/:id`, async (c) => c.json(await core.updateIdea(ctx(c), p(c, 'cid'), p(c, 'id'), await body(c))));
  app.post(`${C}/ideas/:id/review`, async (c) => c.json(await core.reviewIdea(ctx(c), p(c, 'cid'), p(c, 'id'), await body(c))));
  app.post(`${C}/ideas/:id/evidence`, async (c) => c.json(await core.addEvidence(ctx(c), p(c, 'cid'), p(c, 'id'), await body(c)), 201));
  app.patch(`${C}/ideas/:id/evidence/:eid`, async (c) => c.json(await core.updateEvidence(ctx(c), p(c, 'cid'), p(c, 'id'), p(c, 'eid'), await body(c))));
  app.delete(`${C}/ideas/:id/evidence/:eid`, async (c) => c.json(await core.removeEvidence(ctx(c), p(c, 'cid'), p(c, 'id'), p(c, 'eid'))));
  app.post(`${C}/ideas/:id/adapt`, async (c) => c.json(await core.adaptShared(ctx(c), p(c, 'cid'), p(c, 'id'), await body(c)), 201));
  app.get(`${C}/ideas/:id/trace`, async (c) => c.json(await trace(ctx(c), p(c, 'cid'), p(c, 'id'))));
  app.post(`${C}/ideas/:id/brief`, async (c) => c.json(await brief(ctx(c), p(c, 'cid'), p(c, 'id'))));

  app.get(`${C}/posts`, async (c) => c.json(await core.listPosts(ctx(c), p(c, 'cid'))));
  app.post(`${C}/posts`, async (c) => c.json(await core.upsertPost(ctx(c), p(c, 'cid'), await body(c))));
  app.post(`${C}/posts/:pid/links`, async (c) => c.json(await core.linkPost(ctx(c), p(c, 'cid'), p(c, 'pid'), await body(c))));
  app.post(`${C}/coverage`, async (c) => c.json(await core.confirmCoverage(ctx(c), p(c, 'cid'), await body(c)), 201));

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404));
  return app;
}

async function body(c: Context): Promise<Record<string, unknown>> {
  try { return await c.req.json(); } catch { throw new AppError(400, 'bad_json', 'The request body is not valid JSON'); }
}
