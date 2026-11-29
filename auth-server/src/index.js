// Klypix auth: Google, Telegram и вход по коду из письма. Turnstile проверяется здесь, на сервере.
// Бесплатно: Cloudflare Workers Free + D1 Free + Turnstile + бесплатный тариф почтового сервиса.
import {
  codeHash,
  emailBody,
  newCode,
  normalizeEmail,
  parseList,
  signSession,
  turnstileResultOk,
  verifyGoogleIdToken,
  verifySession,
  verifyTelegram,
} from './lib.js';

const CODE_TTL = 10 * 60 * 1000;
const RESEND_AFTER = 60 * 1000;
const MAX_ATTEMPTS = 5;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = parseList(env.ALLOWED_ORIGINS);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(request, env, status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request, env) },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 16_384) throw new HttpError(413, 'Слишком большой запрос');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new HttpError(400, 'Неверный запрос');
  }
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || '';
}

async function bump(env, key, limit, windowMs) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, reset_at FROM counters WHERE key = ?').bind(key).first();
  if (!row || row.reset_at <= now) {
    await env.DB.prepare('INSERT OR REPLACE INTO counters (key, count, reset_at) VALUES (?, 1, ?)').bind(key, now + windowMs).run();
    return true;
  }
  if (row.count >= limit) return false;
  await env.DB.prepare('UPDATE counters SET count = count + 1 WHERE key = ?').bind(key).run();
  return true;
}

async function checkTurnstile(env, request, token) {
  if (!env.TURNSTILE_SECRET) throw new HttpError(503, 'Проверка на бота не настроена', 'turnstile-off');
  if (typeof token !== 'string' || !token || token.length > 2048) {
    throw new HttpError(403, 'Отметьте галочку «Я не робот»', 'turnstile');
  }
  let result;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: clientIp(request) }),
    });
    if (!response.ok) throw new Error(`siteverify ${response.status}`);
    result = await response.json();
  } catch {
    throw new HttpError(403, 'Не удалось проверить галочку. Обновите её и попробуйте снова.', 'turnstile');
  }
  if (!turnstileResultOk(result, { action: 'auth', hostnames: parseList(env.TURNSTILE_HOSTNAMES) })) {
    throw new HttpError(403, 'Проверка на бота не пройдена. Отметьте галочку ещё раз.', 'turnstile');
  }
}

async function sendMail(env, to, message) {
  const provider = String(env.MAIL_PROVIDER || '').toLowerCase();
  if (env.DEV_MAIL_ECHO === '1') return { echoed: true };
  if (!env.MAIL_API_KEY) throw new HttpError(503, 'Отправка писем не настроена', 'mail-off');
  const from = String(env.MAIL_FROM || 'Klypix <code@klypix.ru>');
  let response;
  if (provider === 'brevo') {
    const match = from.match(/^(.*)<([^>]+)>$/);
    response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.MAIL_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: match ? { name: match[1].trim() || 'Klypix', email: match[2].trim() } : { name: 'Klypix', email: from },
        to: [{ email: to }],
        subject: message.subject,
        htmlContent: message.html,
        textContent: message.text,
      }),
    });
  } else {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MAIL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject: message.subject, html: message.html, text: message.text }),
    });
  }
  if (!response.ok) {
    console.log(`mail provider ${provider} status ${response.status}`);
    throw new HttpError(502, 'Не удалось отправить письмо. Попробуйте через минуту.', 'mail-failed');
  }
  return { echoed: false };
}

async function upsertUser(env, { email = null, googleSub = null, tgId = null, name = '' }) {
  const now = Date.now();
  let user = null;
  if (googleSub) user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(googleSub).first();
  if (!user && tgId) user = await env.DB.prepare('SELECT * FROM users WHERE tg_id = ?').bind(tgId).first();
  if (!user && email) user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (user) {
    await env.DB.prepare(
      'UPDATE users SET email = COALESCE(email, ?), google_sub = COALESCE(google_sub, ?), tg_id = COALESCE(tg_id, ?), name = COALESCE(NULLIF(name, \'\'), ?), last_login = ? WHERE id = ?',
    ).bind(email, googleSub, tgId, name, now, user.id).run();
    return { user: { ...user, email: user.email || email, name: user.name || name }, created: false };
  }
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO users (id, email, google_sub, tg_id, name, created_at, last_login) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, email, googleSub, tgId, name, now, now).run();
  return { user: { id, email, name }, created: true };
}

async function issue(request, env, user, provider, created) {
  if (!env.SESSION_SECRET) throw new HttpError(503, 'Вход не настроен', 'session-off');
  const { token, expiresAt } = await signSession(env.SESSION_SECRET, {
    sub: user.id,
    email: user.email || '',
    name: user.name || '',
    provider,
  });
  return json(request, env, 200, {
    token,
    expiresAt,
    created,
    user: { id: user.id, email: user.email || '', name: user.name || '', provider },
  });
}

let jwksCache = { at: 0, data: null };
async function googleJwks() {
  if (jwksCache.data && Date.now() - jwksCache.at < 3600_000) return jwksCache.data;
  const response = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!response.ok) throw new HttpError(502, 'Google не ответил, попробуйте ещё раз');
  jwksCache = { at: Date.now(), data: await response.json() };
  return jwksCache.data;
}

const routes = {
  'GET /config': async (request, env) => {
    const botId = String(env.TELEGRAM_BOT_TOKEN || '').split(':')[0];
    return json(request, env, 200, {
      turnstileSitekey: env.TURNSTILE_SITEKEY || '',
      googleClientId: env.GOOGLE_CLIENT_ID || '',
      telegramBotId: /^\d+$/.test(botId) ? botId : '',
      email: Boolean(env.MAIL_API_KEY || env.DEV_MAIL_ECHO === '1'),
    });
  },

  'POST /email/start': async (request, env) => {
    const body = await readJson(request);
    const email = normalizeEmail(body.email);
    if (!email) throw new HttpError(400, 'Введите почту, например name@example.com');
    await checkTurnstile(env, request, body.turnstile);
    const now = Date.now();
    const row = await env.DB.prepare('SELECT sent_at FROM email_codes WHERE email = ?').bind(email).first();
    if (row && now - row.sent_at < RESEND_AFTER) {
      const wait = Math.ceil((RESEND_AFTER - (now - row.sent_at)) / 1000);
      throw new HttpError(429, `Код уже отправлен. Новый можно запросить через ${wait} с.`, 'too-soon');
    }
    if (!(await bump(env, `mail:${email}`, 8, 24 * 3600_000))) throw new HttpError(429, 'Слишком много писем на эту почту за сутки');
    if (!(await bump(env, `ip:${clientIp(request)}`, 20, 3600_000))) throw new HttpError(429, 'Слишком много попыток. Подождите час.');
    if (!(await bump(env, 'mail:all', Number(env.MAIL_DAILY_LIMIT || 90), 24 * 3600_000))) {
      throw new HttpError(429, 'Лимит писем на сегодня исчерпан. Войдите через Google или Telegram.', 'mail-limit');
    }
    const code = newCode();
    await env.DB.prepare(
      'INSERT OR REPLACE INTO email_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?)',
    ).bind(email, await codeHash(env.SESSION_SECRET || '', email, code), now + CODE_TTL, now).run();
    let sent;
    try {
      sent = await sendMail(env, email, emailBody(code));
    } catch (error) {
      await env.DB.prepare('DELETE FROM email_codes WHERE email = ?').bind(email).run();
      throw error;
    }
    const out = { ok: true, resendAfter: RESEND_AFTER / 1000 };
    if (sent.echoed) out.devCode = code;
    return json(request, env, 200, out);
  },

  'POST /email/verify': async (request, env) => {
    const body = await readJson(request);
    const email = normalizeEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!email || code.length !== 6) throw new HttpError(400, 'Введите 6 цифр из письма');
    const row = await env.DB.prepare('SELECT * FROM email_codes WHERE email = ?').bind(email).first();
    if (!row || row.expires_at < Date.now()) throw new HttpError(400, 'Код устарел. Запросите новый.', 'expired');
    if (row.attempts >= MAX_ATTEMPTS) throw new HttpError(429, 'Слишком много попыток. Запросите новый код.', 'expired');
    const hash = await codeHash(env.SESSION_SECRET || '', email, code);
    if (hash !== row.code_hash) {
      await env.DB.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?').bind(email).run();
      throw new HttpError(400, 'Неверный код. Проверьте письмо.', 'bad-code');
    }
    await env.DB.prepare('DELETE FROM email_codes WHERE email = ?').bind(email).run();
    const { user, created } = await upsertUser(env, { email, name: '' });
    return issue(request, env, user, 'email', created);
  },

  'POST /google': async (request, env) => {
    const body = await readJson(request);
    if (!env.GOOGLE_CLIENT_ID) throw new HttpError(503, 'Вход через Google не настроен', 'google-off');
    const profile = await verifyGoogleIdToken(body.idToken, {
      clientId: env.GOOGLE_CLIENT_ID,
      jwks: await googleJwks(),
      nonce: typeof body.nonce === 'string' ? body.nonce : '',
    });
    if (!profile) throw new HttpError(401, 'Google не подтвердил вход. Попробуйте ещё раз.');
    const { user, created } = await upsertUser(env, { email: profile.email, googleSub: profile.sub, name: profile.name });
    return issue(request, env, user, 'google', created);
  },

  'POST /telegram': async (request, env) => {
    const body = await readJson(request);
    if (!env.TELEGRAM_BOT_TOKEN) throw new HttpError(503, 'Вход через Telegram не настроен', 'telegram-off');
    const profile = await verifyTelegram(env.TELEGRAM_BOT_TOKEN, body.user);
    if (!profile) throw new HttpError(401, 'Telegram не подтвердил вход. Попробуйте ещё раз.');
    const { user, created } = await upsertUser(env, { tgId: profile.id, name: profile.name });
    return issue(request, env, user, 'telegram', created);
  },

  'GET /me': async (request, env) => {
    const auth = request.headers.get('Authorization') || '';
    const claims = await verifySession(env.SESSION_SECRET || '', auth.replace(/^Bearer\s+/i, ''));
    if (!claims) throw new HttpError(401, 'Сессия истекла, войдите снова');
    return json(request, env, 200, { user: { id: claims.sub, email: claims.email, name: claims.name, provider: claims.provider } });
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    if (request.method === 'GET' && url.pathname === '/') return json(request, env, 200, { service: 'klypix-auth', ok: true });
    const handler = routes[`${request.method} ${url.pathname}`];
    if (!handler) return json(request, env, 404, { error: 'Не найдено' });
    if (request.method === 'POST') {
      const origin = request.headers.get('Origin') || '';
      if (!parseList(env.ALLOWED_ORIGINS).includes(origin)) return json(request, env, 403, { error: 'Запрос не с сайта Klypix' });
    }
    try {
      return await handler(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json(request, env, error.status, { error: error.message, code: error.code || '' });
      console.log(`auth error: ${error?.name || 'Error'}`);
      return json(request, env, 500, { error: 'Ошибка сервера, попробуйте ещё раз' });
    }
  },
};
