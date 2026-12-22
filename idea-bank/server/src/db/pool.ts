import pg from 'pg';
import { adminUrl, appUrl } from './config.ts';

export type Db = pg.PoolClient;
let appPool: pg.Pool | null = null;
const getPool = () => (appPool ??= new pg.Pool({ connectionString: appUrl(), max: 10 }));

// Every user request runs in one transaction as the `authenticated` role with the user's id in
// the JWT claims, so row-level security applies to every statement. The app's own login role
// has no table privileges of its own.
export async function asUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
  try {
    await c.query('begin');
    await c.query('set local role authenticated');
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: 'authenticated' })]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Admin connection: seeding and membership management only. Never used for user requests.
export async function asAdmin<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl() });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

export async function closePool() {
  if (appPool) { await appPool.end(); appPool = null; }
}
