// Чистые функции входа: без D1 и сети, поэтому их можно проверять в Node.

const enc = new TextEncoder();

export function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(value) {
  const s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmacKey(rawKey) {
  const keyData = typeof rawKey === 'string' ? enc.encode(rawKey) : rawKey;
  return crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function hmac(rawKey, text) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(rawKey), enc.encode(text)));
}

export function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return null;
  return value;
}

export function newCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, '0');
}

export async function codeHash(secret, email, code) {
  return hex(await hmac(secret, `code:${email}:${code}`));
}

// Сессия: JWT HS256, подпись SESSION_SECRET.
export async function signSession(secret, claims, ttlSeconds = 30 * 24 * 3600, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify({ ...claims, iat, exp: iat + ttlSeconds })));
  const sig = b64url(await hmac(secret, `${header}.${body}`));
  return { token: `${header}.${body}.${sig}`, expiresAt: (iat + ttlSeconds) * 1000 };
}

export async function verifySession(secret, token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const expected = b64url(await hmac(secret, `${parts[0]}.${parts[1]}`));
  if (!safeEqual(expected, parts[2])) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    if (!claims.exp || claims.exp * 1000 < now) return null;
    return claims;
  } catch {
    return null;
  }
}

// Telegram Login Widget: https://core.telegram.org/widgets/login#checking-authorization
export async function verifyTelegram(botToken, data, now = Date.now(), maxAgeSeconds = 86400) {
  if (!botToken || !data || typeof data !== 'object') return null;
  const { hash, ...fields } = data;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
  const checkString = Object.keys(fields)
    .filter((key) => /^[a-z_]{1,32}$/.test(key) && fields[key] != null && typeof fields[key] !== 'object')
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join('\n');
  const secretKey = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(botToken)));
  const expected = hex(await hmac(secretKey, checkString));
  if (!safeEqual(expected, hash)) return null;
  const authDate = Number(fields.auth_date);
  if (!Number.isFinite(authDate) || now / 1000 - authDate > maxAgeSeconds || authDate - now / 1000 > 300) return null;
  if (!/^\d+$/.test(String(fields.id))) return null;
  return {
    id: String(fields.id),
    name: [fields.first_name, fields.last_name].filter(Boolean).join(' ') || (fields.username ? `@${fields.username}` : 'Telegram'),
    username: fields.username || '',
  };
}

// Google ID token (RS256). jwks: { keys: [...] } с https://www.googleapis.com/oauth2/v3/certs
export async function verifyGoogleIdToken(idToken, { clientId, jwks, nonce, now = Date.now() }) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3 || !clientId) return null;
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;
  const jwk = (jwks?.keys || []).find((key) => key.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    fromB64url(parts[2]),
    enc.encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) return null;
  const sec = now / 1000;
  if (!claims.exp || claims.exp < sec - 60) return null;
  if (claims.iat && claims.iat > sec + 300) return null;
  if (nonce != null && claims.nonce !== nonce) return null;
  if (!claims.sub) return null;
  const email = claims.email_verified === true || claims.email_verified === 'true' ? normalizeEmail(claims.email) : null;
  return { sub: String(claims.sub), email, name: claims.name || email || 'Google' };
}

export function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

// Проверка ответа siteverify. hostnames "*" — только для локальной разработки с тестовыми ключами.
export function turnstileResultOk(result, { action, hostnames }) {
  if (!result || result.success !== true) return false;
  if (hostnames.includes('*')) return true;
  if (action && result.action !== action) return false;
  return hostnames.includes(result.hostname);
}

export function emailBody(code) {
  const text = `Ваш код для входа в Klypix: ${code}\n\nКод действует 10 минут. Если вы не входили в Klypix, просто удалите это письмо.`;
  const html = `<!doctype html><html lang="ru"><body style="margin:0;background:#000;color:#fcfdff;font:16px/1.55 Arial,sans-serif">
<div style="max-width:480px;margin:0 auto;padding:40px 24px">
<p style="margin:0 0 24px;font-size:19px;font-weight:600">Klypix</p>
<p style="margin:0 0 16px">Ваш код для входа:</p>
<p style="margin:0 0 24px;font:32px/1.2 'Courier New',monospace;letter-spacing:.2em">${code}</p>
<p style="margin:0;color:#a1a4a5;font-size:14px">Код действует 10 минут. Если вы не входили в Klypix, просто удалите это письмо.</p>
</div></body></html>`;
  return { subject: `Код входа в Klypix: ${code}`, text, html };
}
