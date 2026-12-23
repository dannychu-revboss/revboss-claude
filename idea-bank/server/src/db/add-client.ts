// Add a real client to a LOCAL database, with its authors and a local strategist who can use it.
// There is no admin screen for this yet. Safe to run again: existing rows are reused.
//
//   npm run client:add -- "JustFund" "Iara Peng" [more authors...] [--tz America/Los_Angeles] [--me "Your Name"]
//
// The client gets its own private collection. A local user ("Me (local)" unless --me is given)
// becomes its strategist; pick that user in the app's user menu. Note: `npm run db:reset` wipes
// everything, including clients added here; run this again afterwards.
import pg from 'pg';
import { adminUrl, assertLocal } from './config.ts';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const tz = opt('tz', 'America/Chicago');
const me = opt('me', 'Me (local)');
const [name, ...authors] = args;
if (!name) {
  console.error('usage: npm run client:add -- "Client name" "Author name" [...] [--tz Area/City] [--me "Your name"]');
  process.exit(1);
}
const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const speakerKey = (a: string) => a.toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9_-]/g, '').slice(0, 40);

const url = adminUrl();
assertLocal(url);
const db = new pg.Client({ connectionString: url });
await db.connect();
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
try {
  await db.query('begin');
  if (!(await one('select 1 as ok from pg_timezone_names where name = $1', [tz]))) throw new Error(`Unknown time zone ${tz}`);
  const ws = await one('select id from ib.workspaces order by created_at limit 1');
  if (!ws) throw new Error('No workspace yet: run `npm run db:reset` first, then this command.');
  const client = await one('select id, time_zone from ib.clients where workspace_id = $1 and slug = $2', [ws.id, slug])
    ?? await one(`insert into ib.clients (workspace_id, name, slug, time_zone) values ($1,$2,$3,$4) returning id, time_zone`, [ws.id, name, slug, tz]);
  const col = await one('select id from ib.collections where client_id = $1', [client.id])
    ?? await one(`insert into ib.collections (workspace_id, kind, client_id, name) values ($1,'client',$2,$3) returning id`, [ws.id, client.id, name]);
  const email = `${me.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || 'me'}@local.test`;
  const user = await one('select id from ib.users where email = $1', [email])
    ?? await one('insert into ib.users (workspace_id, name, email) values ($1,$2,$3) returning id', [ws.id, me, email]);
  await db.query(`insert into ib.memberships (user_id, collection_id, role) values ($1,$2,'strategist')
    on conflict (user_id, collection_id) do update set role = 'strategist'`, [user.id, col.id]);
  const made: string[] = [];
  for (const a of authors) {
    const found = await one('select id from ib.authors where collection_id = $1 and lower(name) = lower($2)', [col.id, a]);
    if (found) continue;
    await db.query('insert into ib.authors (collection_id, name, speaker_key, created_by) values ($1,$2,$3,$4)', [col.id, a, speakerKey(a) || null, user.id]);
    made.push(a);
  }
  await db.query('commit');
  console.log(`Client "${name}" ready (time zone ${client.time_zone}).`);
  console.log(`Authors added: ${made.join(', ') || 'none new'}.`);
  console.log(`In the app, pick "${me}" in the user menu, then "${name}" in the client menu.`);
} catch (e) {
  await db.query('rollback');
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
