// Сессия входа — тот же JWT HS256, что выдаёт Worker klypix-auth (общий секрет SESSION_SECRET).

const enc = new TextEncoder();

function fromB64url(value) {
  const s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** claims сессии или null: подпись не сошлась либо срок вышел. */
export async function verifySession(secret, token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (!secret || parts.length !== 3) return null;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${parts[0]}.${parts[1]}`)));
  if (!safeEqual(b64url(sig), parts[2])) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    if (!claims.exp || claims.exp * 1000 < now) return null;
    return claims;
  } catch {
    return null;
  }
}
