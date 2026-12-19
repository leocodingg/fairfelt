// Sign-in. Google proves who someone is (an ID token signed by Google); after that the
// server hands out its own signed session token so the browser stays signed in.

import crypto from 'node:crypto';

const b64u = (x) => Buffer.from(x).toString('base64url');

export function signToken(secret, uid) {
  const body = b64u(JSON.stringify({ u: uid, t: Date.now() }));
  return `${body}.${b64u(crypto.createHmac('sha256', secret).update(body).digest())}`;
}

export function readToken(secret, token, maxAgeMs = 90 * 864e5) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const { u, t } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return Date.now() - t > maxAgeMs ? null : u;
  } catch { return null; }
}

let cache = { keys: null, at: 0 };
async function googleKeys(force) {
  if (!force && cache.keys && Date.now() - cache.at < 6 * 3600e3) return cache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('Could not load Google signing keys.');
  cache = { keys: (await r.json()).keys, at: Date.now() };
  return cache.keys;
}

/**
 * Verify a "Sign in with Google" ID token locally: RS256 signature against Google's
 * published keys, audience = our client ID, issuer = Google, not expired.
 */
export async function verifyGoogleIdToken(idToken, clientId, getKeys = googleKeys) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed sign-in token.');
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch { throw new Error('Malformed sign-in token.'); }
  if (header.alg !== 'RS256') throw new Error('Unexpected signing algorithm.');
  let jwk = (await getKeys(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await getKeys(true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Unknown signing key.');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Sign-in token signature is not valid.');
  if (claims.aud !== clientId) throw new Error('Sign-in token was issued for a different app.');
  if (claims.iss !== 'accounts.google.com' && claims.iss !== 'https://accounts.google.com') throw new Error('Unexpected token issuer.');
  if (!(claims.exp * 1000 > Date.now() - 60000)) throw new Error('Sign-in token has expired.');
  if (!claims.sub) throw new Error('Sign-in token has no account id.');
  return claims;
}
