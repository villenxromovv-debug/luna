// Klypix auth: Google, Telegram и вход по коду из письма. Turnstile проверяется здесь, на сервере.
// Бесплатно: Cloudflare Workers Free + D1 Free + Turnstile + бесплатный тариф почтового сервиса.
import {
  b64url,
  sha256Hex,
  safeEqual,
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

async function upsertUser(env, { email = null, googleSub = null, tgId = null, name = '', phone = null, tgUsername = null }) {
  const now = Date.now();
  let user = null;
  if (googleSub) user = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(googleSub).first();
  if (!user && tgId) user = await env.DB.prepare('SELECT * FROM users WHERE tg_id = ?').bind(tgId).first();
  if (!user && email) user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (user) {
    await env.DB.prepare(
      'UPDATE users SET email = COALESCE(email, ?), google_sub = COALESCE(google_sub, ?), tg_id = COALESCE(tg_id, ?), name = COALESCE(NULLIF(name, \'\'), ?), phone = COALESCE(?, phone), tg_username = COALESCE(?, tg_username), last_login = ? WHERE id = ?',
    ).bind(email, googleSub, tgId, name, phone, tgUsername, now, user.id).run();
    return { user: { ...user, email: user.email || email, name: user.name || name }, created: false };
  }
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO users (id, email, google_sub, tg_id, name, phone, tg_username, created_at, last_login) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, email, googleSub, tgId, name, phone, tgUsername, now, now).run();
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
      telegramBot: env.TELEGRAM_BOT_TOKEN ? String(env.TELEGRAM_BOT_USERNAME || '') : '',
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

/* ---------- Вход через бота Telegram (deep link + «Поделиться контактом») ---------- */

const TG_PENDING_TTL = 5 * 60 * 1000;
const TG_EXCHANGE_TTL = 10 * 60 * 1000;
const TG_TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

function siteUrl(env) {
  return String(env.SITE_URL || 'https://klypix.ru').replace(/\/$/, '');
}

async function tgApi(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error('no bot token');
  const base = String(env.TELEGRAM_API_BASE || 'https://api.telegram.org');
  const response = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.ok) console.log(`telegram ${method} failed: ${response.status} ${data.description || ''}`);
  return data;
}

function say(env, chatId, text, replyMarkup) {
  return tgApi(env, 'sendMessage', { chat_id: chatId, text, reply_markup: replyMarkup, disable_web_page_preview: true });
}

const SITE_BUTTON = (env) => ({ inline_keyboard: [[{ text: 'Открыть klypix.ru', url: `${siteUrl(env)}/login/` }]] });

async function tgStartCommand(env, msg, token) {
  const chatId = msg.chat.id;
  const fromId = String(msg.from.id);
  if (!(await bump(env, `tgstart:${fromId}`, 10, 3600_000))) {
    await say(env, chatId, 'Слишком много попыток входа. Подождите час и попробуйте снова.');
    return;
  }
  const now = Date.now();
  let row = await env.DB.prepare('SELECT * FROM tg_logins WHERE id = ?').bind(token).first();
  if (!row) {
    // Бот получил /start раньше, чем сайт успел записать заявку: создаём её, сайт допишет ключ опроса.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO tg_logins (id, status, tg_id, created_at, expires_at) VALUES (?, 'pending', ?, ?, ?)",
    ).bind(token, fromId, now, now + TG_PENDING_TTL).run();
    row = await env.DB.prepare('SELECT * FROM tg_logins WHERE id = ?').bind(token).first();
  }
  if (!row || row.status !== 'pending' || row.expires_at < now) {
    await say(env, chatId, 'Ссылка для входа устарела. Вернитесь на klypix.ru и нажмите «Продолжить с Telegram» ещё раз.', SITE_BUTTON(env));
    return;
  }
  if (row.tg_id && row.tg_id !== fromId) {
    await say(env, chatId, 'Эта ссылка уже открыта в другом аккаунте Telegram. Нажмите «Продолжить с Telegram» на сайте ещё раз.', SITE_BUTTON(env));
    return;
  }
  if (!row.tg_id) await env.DB.prepare('UPDATE tg_logins SET tg_id = ? WHERE id = ?').bind(fromId, token).run();
  await say(
    env,
    chatId,
    'Здравствуйте! Это вход на сайт klypix.ru.\n\nНажмите кнопку «📱 Поделиться контактом» внизу, и мы создадим или откроем ваш аккаунт Klypix. Мы получим только имя и номер телефона, доступа к вашему Telegram у нас не будет.\n\nЕсли вы сейчас не входили на klypix.ru, просто ничего не нажимайте.',
    { keyboard: [[{ text: '📱 Поделиться контактом', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true },
  );
}

async function tgContact(env, msg) {
  const chatId = msg.chat.id;
  const fromId = String(msg.from.id);
  const contact = msg.contact;
  if (!contact || String(contact.user_id || '') !== fromId) {
    await say(env, chatId, 'Нужен именно ваш контакт. Нажмите кнопку «📱 Поделиться контактом» внизу.');
    return;
  }
  if (!(await bump(env, `tgcontact:${fromId}`, 10, 3600_000))) {
    await say(env, chatId, 'Слишком много попыток входа. Подождите час и попробуйте снова.');
    return;
  }
  const now = Date.now();
  const row = await env.DB.prepare(
    "SELECT * FROM tg_logins WHERE tg_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
  ).bind(fromId, now).first();
  if (!row) {
    await say(env, chatId, 'Ссылка для входа устарела. Вернитесь на klypix.ru и нажмите «Продолжить с Telegram» ещё раз.', { remove_keyboard: true });
    return;
  }
  const name = [contact.first_name || msg.from.first_name, contact.last_name || msg.from.last_name].filter(Boolean).join(' ')
    || (msg.from.username ? `@${msg.from.username}` : 'Telegram');
  const digits = String(contact.phone_number || '').replace(/[^\d]/g, '');
  const phone = digits ? `+${digits}` : null;
  const { user, created } = await upsertUser(env, { tgId: fromId, name, phone, tgUsername: msg.from.username || null });
  const linkKey = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const changed = await env.DB.prepare(
    "UPDATE tg_logins SET status = 'confirmed', user_id = ?, created_user = ?, link_hash = ?, expires_at = ? WHERE id = ? AND status = 'pending'",
  ).bind(user.id, created ? 1 : 0, await sha256Hex(linkKey), now + TG_EXCHANGE_TTL, row.id).run();
  if (!changed.meta?.changes) return;
  await say(env, chatId, 'Контакт получен ✅', { remove_keyboard: true });
  await say(env, chatId, 'Готово! Вернитесь на klypix.ru — вход выполнен.', {
    inline_keyboard: [[{ text: 'Вернуться на Klypix', url: `${siteUrl(env)}/login/?tg=${linkKey}` }]],
  });
}

async function tgExchange(request, env, row) {
  const done = await env.DB.prepare("UPDATE tg_logins SET status = 'used' WHERE id = ? AND status = 'confirmed'").bind(row.id).run();
  if (!done.meta?.changes) return json(request, env, 200, { status: 'used' });
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
  if (!user) throw new HttpError(410, 'Аккаунт не найден, начните вход заново', 'expired');
  return issue(request, env, user, 'telegram', Boolean(row.created_user));
}

Object.assign(routes, {
  'POST /telegram/start': async (request, env) => {
    if (!env.TELEGRAM_BOT_TOKEN) throw new HttpError(503, 'Вход через Telegram не настроен', 'telegram-off');
    const body = await readJson(request);
    const token = String(body.token || '');
    const pollKey = String(body.pollKey || '');
    if (!TG_TOKEN_RE.test(token) || !TG_TOKEN_RE.test(pollKey)) throw new HttpError(400, 'Неверный запрос');
    if (!(await bump(env, `tgsite:${clientIp(request)}`, 15, 600_000))) throw new HttpError(429, 'Слишком много попыток. Подождите 10 минут.');
    const now = Date.now();
    const pollHash = await sha256Hex(pollKey);
    await env.DB.prepare(
      "INSERT INTO tg_logins (id, poll_hash, status, created_at, expires_at) VALUES (?, ?, 'pending', ?, ?) ON CONFLICT(id) DO UPDATE SET poll_hash = excluded.poll_hash WHERE tg_logins.poll_hash IS NULL AND tg_logins.status = 'pending'",
    ).bind(token, pollHash, now, now + TG_PENDING_TTL).run();
    const row = await env.DB.prepare('SELECT poll_hash, expires_at FROM tg_logins WHERE id = ?').bind(token).first();
    if (!row || row.poll_hash !== pollHash) throw new HttpError(409, 'Начните вход заново');
    return json(request, env, 200, { ok: true, expiresAt: row.expires_at, bot: env.TELEGRAM_BOT_USERNAME || '' });
  },

  'POST /telegram/poll': async (request, env) => {
    const body = await readJson(request);
    const token = String(body.token || '');
    const pollKey = String(body.pollKey || '');
    if (!TG_TOKEN_RE.test(token) || !TG_TOKEN_RE.test(pollKey)) throw new HttpError(400, 'Неверный запрос');
    const row = await env.DB.prepare('SELECT * FROM tg_logins WHERE id = ?').bind(token).first();
    if (!row || !row.poll_hash || !safeEqual(row.poll_hash, await sha256Hex(pollKey))) {
      return json(request, env, 200, { status: 'unknown' });
    }
    if (row.status === 'used') return json(request, env, 200, { status: 'used' });
    if (row.expires_at < Date.now()) return json(request, env, 200, { status: 'expired' });
    if (row.status === 'pending') return json(request, env, 200, { status: 'pending', opened: Boolean(row.tg_id) });
    return tgExchange(request, env, row);
  },

  'POST /telegram/link': async (request, env) => {
    const body = await readJson(request);
    const key = String(body.key || '');
    if (!TG_TOKEN_RE.test(key)) throw new HttpError(400, 'Ссылка для входа повреждена', 'expired');
    if (!(await bump(env, `tglink:${clientIp(request)}`, 30, 600_000))) throw new HttpError(429, 'Слишком много попыток. Подождите 10 минут.');
    const row = await env.DB.prepare('SELECT * FROM tg_logins WHERE link_hash = ?').bind(await sha256Hex(key)).first();
    if (!row) throw new HttpError(404, 'Ссылка для входа не найдена. Нажмите «Продолжить с Telegram» ещё раз.', 'expired');
    if (row.status === 'used') return json(request, env, 200, { status: 'used' });
    if (row.status !== 'confirmed' || row.expires_at < Date.now()) {
      throw new HttpError(410, 'Ссылка для входа устарела. Нажмите «Продолжить с Telegram» ещё раз.', 'expired');
    }
    return tgExchange(request, env, row);
  },

  'POST /telegram/webhook': async (request, env) => {
    const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response('forbidden', { status: 403 });
    }
    let update;
    try {
      update = JSON.parse(await request.text());
    } catch {
      return new Response('ok');
    }
    const msg = update.message;
    try {
      if (msg?.chat?.type === 'private' && msg.from && !msg.from.is_bot) {
        const start = typeof msg.text === 'string' ? msg.text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/) : null;
        if (start && start[1] && TG_TOKEN_RE.test(start[1])) {
          await tgStartCommand(env, msg, start[1]);
        } else if (msg.contact) {
          await tgContact(env, msg);
        } else {
          await say(env, msg.chat.id, 'Этот бот нужен для входа на klypix.ru. Откройте сайт и нажмите «Продолжить с Telegram».', SITE_BUTTON(env));
        }
      }
    } catch (error) {
      console.log(`webhook error: ${error?.message || error}`);
    }
    return new Response('ok');
  },

  // Настройка бота самим Worker (токен бота не покидает Cloudflare). Доступ по TELEGRAM_WEBHOOK_SECRET.
  'POST /telegram/setup': async (request, env) => {
    const key = request.headers.get('X-Setup-Key') || '';
    if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(key, env.TELEGRAM_WEBHOOK_SECRET)) return new Response('forbidden', { status: 403 });
    const url = new URL(request.url);
    const me = await tgApi(env, 'getMe', {});
    if (!me.ok) return Response.json({ ok: false, step: 'getMe', description: me.description || '' });
    const hook = await tgApi(env, 'setWebhook', {
      url: `${url.origin}/telegram/webhook`,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message'],
      drop_pending_updates: true,
    });
    await tgApi(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Войти на klypix.ru' }] });
    await tgApi(env, 'setMyShortDescription', { short_description: 'Вход на klypix.ru в одно касание: поделитесь контактом, и вы в аккаунте.' });
    await tgApi(env, 'setMyDescription', { description: 'Бот для входа на klypix.ru. Нажмите «Продолжить с Telegram» на сайте, затем «Поделиться контактом» здесь. Мы получаем только имя и номер, доступа к вашему Telegram у нас нет.' });
    const info = await tgApi(env, 'getWebhookInfo', {});
    return Response.json({
      ok: Boolean(hook.ok),
      bot: me.result?.username || '',
      webhook: { url: info.result?.url || '', pending: info.result?.pending_update_count ?? null, lastError: info.result?.last_error_message || '' },
    });
  },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    if (request.method === 'GET' && url.pathname === '/') return json(request, env, 200, { service: 'klypix-auth', ok: true });
    const handler = routes[`${request.method} ${url.pathname}`];
    if (!handler) return json(request, env, 404, { error: 'Не найдено' });
    if (request.method === 'POST' && !['/telegram/webhook', '/telegram/setup'].includes(url.pathname)) {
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
