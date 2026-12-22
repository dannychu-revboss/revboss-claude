// Signed session cookie. In fixture mode a seeded user can sign in without a password; in a
// deployed app this is replaced by Supabase Auth (or the team's SSO) and the same user id flows
// into asUser(). The id in the cookie is only trusted after the HMAC checks out.
import { createHmac, timingSafeEqual } from 'node:crypto';

const secret = () => {
  const s = process.env.SESSION_SECRET;
  if (s && s.length >= 32) return s;
  if ((process.env.AUTH_MODE ?? 'fixture') === 'fixture') return 'fixture-mode-session-secret-not-for-production';
  throw new Error('SESSION_SECRET (32+ chars) is required outside fixture mode');
};
const b64 = (s: string) => Buffer.from(s).toString('base64url');
export const sign = (p: string) => createHmac('sha256', secret()).update(p).digest('base64url');

export function makeSession(userId: string, ttlSeconds = 12 * 3600) {
  const payload = b64(JSON.stringify({ uid: userId, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  return `${payload}.${sign(payload)}`;
}

export function readSession(token: string | undefined): string | null {
  if (!token) return null;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return null;
  const want = Buffer.from(sign(payload));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof uid !== 'string' || typeof exp !== 'number' || exp < Date.now() / 1000) return null;
    return uid;
  } catch { return null; }
}
