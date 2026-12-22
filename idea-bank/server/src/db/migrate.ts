// Applies migrations/*.sql in order. Local only by default: it refuses non-local hosts unless
// ALLOW_REMOTE_MIGRATIONS=1, so a stray env var cannot touch a remote database.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { adminUrl, appUrl, assertLocal } from './config.ts';

export async function migrate(url = adminUrl(), { reset = false } = {}) {
  assertLocal(url);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    if (reset) await c.query('drop schema if exists ib cascade; drop schema if exists ib_private cascade; drop schema if exists ib_meta cascade;');
    await c.query('create schema if not exists ib_meta; create table if not exists ib_meta.migrations (name text primary key, applied_at timestamptz not null default now())');
    const dir = join(import.meta.dirname, '../../migrations');
    const done = new Set((await c.query('select name from ib_meta.migrations')).rows.map((r) => r.name));
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('begin');
      try {
        await c.query(readFileSync(join(dir, f), 'utf8'));
        await c.query('insert into ib_meta.migrations (name) values ($1)', [f]);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
    // Local login role for the app. It owns nothing and can only act as `authenticated`.
    const app = new URL(appUrl());
    const role = decodeURIComponent(app.username);
    await c.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = '${role.replace(/'/g, "''")}') then
        create role "${role.replace(/"/g, '""')}" login noinherit;
      end if; end $$`);
    await c.query(`alter role "${role.replace(/"/g, '""')}" password ${pg.escapeLiteral(decodeURIComponent(app.password))}`);
    await c.query(`grant authenticated to "${role.replace(/"/g, '""')}"`);
  } finally {
    await c.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate(adminUrl(), { reset: process.argv.includes('--reset') })
    .then(() => console.log('migrations applied'))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
