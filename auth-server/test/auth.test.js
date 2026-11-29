import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import {
  b64url,
  hex,
  signSession,
  turnstileResultOk,
  verifyGoogleIdToken,
  verifySession,
  verifyTelegram,
} from '../src/lib.js';
import { fakeD1 } from './fake-d1.js';

const enc = new TextEncoder();
const ORIGIN = 'https://klypix.ru';

function makeEnv(extra = {}) {
  return {
    DB: fakeD1(),
    ALLOWED_ORIGINS: ORIGIN,
    TURNSTILE_SECRET: 'test-turnstile-secret',
    TURNSTILE_SITEKEY: 'site-key',
    TURNSTILE_HOSTNAMES: 'klypix.ru',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    MAIL_PROVIDER: 'resend',
    MAIL_API_KEY: 'test-mail-key',
    MAIL_FROM: 'Klypix <code@klypix.ru>',
    MAIL_DAILY_LIMIT: '90',
    ...extra,
  };
}

const sentMail = [];
const usedTokens = new Set();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('turnstile/v0/siteverify')) {
    const params = new URLSearchParams(init.body);
    const token = params.get('response');
    if (token === 'good' && !usedTokens.has(token + params.get('remoteip'))) {
      usedTokens.add(token + params.get('remoteip'));
      return Response.json({ success: true, action: 'auth', hostname: 'klypix.ru' });
    }
    if (token === 'otherhost') return Response.json({ success: true, action: 'auth', hostname: 'evil.example' });
    return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] });
  }
  if (u === 'https://api.resend.com/emails') {
    const body = JSON.parse(init.body);
    sentMail.push(body);
    assert.equal(init.headers.Authorization, 'Bearer test-mail-key');
    return Response.json({ id: 'x' });
  }
  return realFetch(url, init);
};

let ipCounter = 0;
function post(env, path, body, origin = ORIGIN) {
  ipCounter += 1;
  return worker.fetch(
    new Request(`https://auth.test${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.0.${ipCounter}` },
      body: JSON.stringify(body),
    }),
    env,
  );
}

test('email: Turnstile обязателен, код уходит письмом, вход по коду, повтор кода не работает', async () => {
  const env = makeEnv();
  let res = await post(env, '/email/start', { email: 'User@Example.com' });
  assert.equal(res.status, 403);
  res = await post(env, '/email/start', { email: 'user@example.com', turnstile: 'bad' });
  assert.equal(res.status, 403);
  res = await post(env, '/email/start', { email: 'user@example.com', turnstile: 'otherhost' });
  assert.equal(res.status, 403);
  sentMail.length = 0;
  res = await post(env, '/email/start', { email: 'User@Example.com', turnstile: 'good' });
  assert.equal(res.status, 200);
  const started = await res.json();
  assert.equal(started.devCode, undefined, 'код не должен возвращаться в ответе');
  assert.equal(sentMail.length, 1);
  assert.deepEqual(sentMail[0].to, ['user@example.com']);
  const code = sentMail[0].text.match(/(\d{6})/)[1];

  // Повторная отправка раньше минуты запрещена
  res = await post(env, '/email/start', { email: 'user@example.com', turnstile: 'good' });
  assert.equal(res.status, 429);

  res = await post(env, '/email/verify', { email: 'user@example.com', code: code === '000000' ? '111111' : '000000' });
  assert.equal(res.status, 400);
  res = await post(env, '/email/verify', { email: 'user@example.com', code });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.created, true);
  assert.equal(data.user.email, 'user@example.com');
  const claims = await verifySession(env.SESSION_SECRET, data.token);
  assert.equal(claims.email, 'user@example.com');

  res = await post(env, '/email/verify', { email: 'user@example.com', code });
  assert.equal(res.status, 400, 'код одноразовый');

  const me = await worker.fetch(new Request('https://auth.test/me', { headers: { Authorization: `Bearer ${data.token}` } }), env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, 'user@example.com');
});

test('email: после 5 неверных кодов нужен новый код', async () => {
  const env = makeEnv();
  sentMail.length = 0;
  await post(env, '/email/start', { email: 'a@b.co', turnstile: 'good' });
  const code = sentMail[0].text.match(/(\d{6})/)[1];
  const wrong = code === '123456' ? '654321' : '123456';
  for (let i = 0; i < 5; i += 1) await post(env, '/email/verify', { email: 'a@b.co', code: wrong });
  const res = await post(env, '/email/verify', { email: 'a@b.co', code });
  assert.equal(res.status, 429);
});

test('POST с чужого сайта отклоняется', async () => {
  const res = await post(makeEnv(), '/email/start', { email: 'a@b.co', turnstile: 'good' }, 'https://evil.example');
  assert.equal(res.status, 403);
});

test('без ключа почты: понятная ошибка, код не сохраняется', async () => {
  const env = makeEnv({ MAIL_API_KEY: '' });
  const res = await post(env, '/email/start', { email: 'a@b.co', turnstile: 'good' });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'mail-off');
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM email_codes').get().n, 0);
});

test('/config не выдаёт секретов', async () => {
  const env = makeEnv({ TELEGRAM_BOT_TOKEN: '123456:SECRET-PART', GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com' });
  const res = await worker.fetch(new Request('https://auth.test/config', { headers: { Origin: ORIGIN } }), env);
  const text = await res.text();
  assert.ok(!text.includes('SECRET-PART'));
  assert.ok(!text.includes('test-mail-key'));
  assert.ok(!text.includes('test-turnstile-secret'));
  const cfg = JSON.parse(text);
  assert.equal(cfg.telegramBotId, '123456');
  assert.equal(cfg.googleClientId, 'cid.apps.googleusercontent.com');
  assert.equal(cfg.email, true);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

async function telegramPayload(token, fields) {
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = await crypto.subtle.digest('SHA-256', enc.encode(token));
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return { ...fields, hash: hex(await crypto.subtle.sign('HMAC', key, enc.encode(check))) };
}

test('Telegram: подпись проверяется, подделка и старые данные отклоняются', async () => {
  const token = '42:abc';
  const now = Date.now();
  const fields = { id: 777, first_name: 'Иван', username: 'ivan', auth_date: Math.floor(now / 1000) };
  const good = await telegramPayload(token, fields);
  assert.equal((await verifyTelegram(token, good, now)).id, '777');
  assert.equal(await verifyTelegram(token, { ...good, id: 778 }, now), null);
  assert.equal(await verifyTelegram('42:other', good, now), null);
  const old = await telegramPayload(token, { ...fields, auth_date: Math.floor(now / 1000) - 200000 });
  assert.equal(await verifyTelegram(token, old, now), null);

  const env = makeEnv({ TELEGRAM_BOT_TOKEN: token });
  const res = await post(env, '/telegram', { user: good });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.user.provider, 'telegram');
  assert.equal(data.user.name, 'Иван');
  const again = await (await post(env, '/telegram', { user: good })).json();
  assert.equal(again.created, false);
  assert.equal(again.user.id, data.user.id);
});

test('Google: ID token проверяется по ключу, aud, iss, nonce', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const jwks = { keys: [{ ...jwk, kid: 'k1' }] };
  async function idToken(claims, kid = 'k1') {
    const h = b64url(enc.encode(JSON.stringify({ alg: 'RS256', kid })));
    const b = b64url(enc.encode(JSON.stringify(claims)));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(`${h}.${b}`)));
    return `${h}.${b}.${b64url(sig)}`;
  }
  const now = Date.now();
  const base = {
    iss: 'https://accounts.google.com',
    aud: 'cid',
    sub: '1001',
    email: 'G@Mail.com',
    email_verified: true,
    name: 'Гоша',
    nonce: 'n1',
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + 3600,
  };
  const ok = await verifyGoogleIdToken(await idToken(base), { clientId: 'cid', jwks, nonce: 'n1', now });
  assert.deepEqual(ok, { sub: '1001', email: 'g@mail.com', name: 'Гоша' });
  assert.equal(await verifyGoogleIdToken(await idToken({ ...base, aud: 'other' }), { clientId: 'cid', jwks, nonce: 'n1', now }), null);
  assert.equal(await verifyGoogleIdToken(await idToken({ ...base, iss: 'evil' }), { clientId: 'cid', jwks, nonce: 'n1', now }), null);
  assert.equal(await verifyGoogleIdToken(await idToken(base), { clientId: 'cid', jwks, nonce: 'n2', now }), null);
  assert.equal(await verifyGoogleIdToken(await idToken({ ...base, exp: 1 }), { clientId: 'cid', jwks, nonce: 'n1', now }), null);
  const tampered = (await idToken(base)).split('.');
  tampered[1] = b64url(enc.encode(JSON.stringify({ ...base, sub: '2' })));
  assert.equal(await verifyGoogleIdToken(tampered.join('.'), { clientId: 'cid', jwks, nonce: 'n1', now }), null);
  const unverified = await verifyGoogleIdToken(await idToken({ ...base, email_verified: false }), { clientId: 'cid', jwks, nonce: 'n1', now });
  assert.equal(unverified.email, null);
});

test('сессия: подпись и срок', async () => {
  const { token } = await signSession('s', { sub: 'u' }, 60, 1_000_000);
  assert.equal((await verifySession('s', token, 1_000_000)).sub, 'u');
  assert.equal(await verifySession('other', token, 1_000_000), null);
  assert.equal(await verifySession('s', token, 1_000_000 + 61_000), null);
});

test('turnstile: hostname и action', () => {
  const opts = { action: 'auth', hostnames: ['klypix.ru'] };
  assert.equal(turnstileResultOk({ success: true, action: 'auth', hostname: 'klypix.ru' }, opts), true);
  assert.equal(turnstileResultOk({ success: true, action: 'login', hostname: 'klypix.ru' }, opts), false);
  assert.equal(turnstileResultOk({ success: true, action: 'auth', hostname: 'x.ru' }, opts), false);
  assert.equal(turnstileResultOk({ success: false }, opts), false);
});
