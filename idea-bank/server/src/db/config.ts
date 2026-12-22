// Database and runtime configuration. Defaults point at the throwaway local cluster from
// scripts/pg-local.sh; nothing here reaches a remote service unless you configure it.
const PORT = process.env.PGPORT_LOCAL ?? '54329';
const DB = process.env.NODE_ENV === 'test' ? 'idea_bank_test' : 'idea_bank';

export const adminUrl = () => process.env.ADMIN_DATABASE_URL ?? `postgres://postgres@127.0.0.1:${PORT}/${DB}`;
export const appUrl = () => process.env.DATABASE_URL ?? `postgres://idea_bank_app:local-dev-only@127.0.0.1:${PORT}/${DB}`;

export function assertLocal(url: string) {
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host) && process.env.ALLOW_REMOTE_MIGRATIONS !== '1') {
    throw new Error(`refusing to run against non-local host ${host}; set ALLOW_REMOTE_MIGRATIONS=1 if you really mean it`);
  }
}

export const providerMode = () => process.env.PROVIDER_MODE ?? 'fixture';
export const authMode = () => process.env.AUTH_MODE ?? 'fixture';
// Frozen clock. Fixture mode defaults to the spec's reference instant so synthetic history and
// coverage line up; FIXED_NOW=off uses real time.
export const REFERENCE_NOW = '2026-12-22T18:00:00Z';
export const fixedNow = () => {
  const v = process.env.FIXED_NOW ?? (providerMode() === 'fixture' ? REFERENCE_NOW : 'off');
  return v === 'off' ? null : new Date(v);
};
export const now = () => fixedNow() ?? new Date();
