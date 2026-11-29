import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeD1 } from './fake-d1.js';

const ORIGIN = 'https://klypix.ru';
const HOOK = 'hook-secret-0123456789';
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/bot')) {
    const method = u.split('/').pop();
    sent.push({ method, body: JSON.parse(init.body || '{}') });
    if (method === 'getMe') return Response.json({ ok: true, result: { username: 'KlypixLoginBot' } });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: 'https://auth.test/telegram/webhook', pending_update_count: 0 } });
    return Response.json({ ok: true, result: {} });
  }
  return realFetch(url, init);
};

function env(extra = {}) {
  return {
    DB: fakeD1(),
    ALLOWED_ORIGINS: ORIGIN,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    TELEGRAM_BOT_TOKEN: '8909218751:test',
    TELEGRAM_BOT_USERNAME: 'KlypixLoginBot',
    TELEGRAM_WEBHOOK_SECRET: HOOK,
    SITE_URL: 'https://klypix.ru',
    ...extra,
  };
}
let ip = 0;
const post = (e, path, body, headers = { Origin: ORIGIN }) => {
  ip += 1;
  return worker.fetch(new Request(`https://auth.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.1.0.${ip}`, ...headers },
    body: JSON.stringify(body),
  }), e);
};
const hook = (e, message, secret = HOOK) => post(e, '/telegram/webhook', { update_id: 1, message }, { 'X-Telegram-Bot-Api-Secret-Token': secret });
const rnd = () => Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
const from = (id, extra = {}) => ({ id, is_bot: false, first_name: 'Иван', username: 'ivan', ...extra });
const chat = (id) => ({ id, type: 'private' });

test('бот: /start → кнопка контакта → контакт → сайт получает сессию один раз', async () => {
  const e = env();
  const token = rnd();
  const pollKey = rnd();
  let res = await post(e, '/telegram/start', { token, pollKey });
  assert.equal(res.status, 200);
  res = await post(e, '/telegram/poll', { token, pollKey });
  assert.deepEqual(await res.json(), { status: 'pending', opened: false });

  sent.length = 0;
  assert.equal((await hook(e, { message_id: 1, from: from(555), chat: chat(555), text: `/start ${token}` })).status, 200);
  const greet = sent.find((m) => m.method === 'sendMessage');
  assert.match(greet.body.text, /klypix\.ru/);
  assert.equal(greet.body.reply_markup.keyboard[0][0].request_contact, true);
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).opened, true);

  // чужой контакт не принимается
  sent.length = 0;
  await hook(e, { message_id: 2, from: from(555), chat: chat(555), contact: { phone_number: '+79990000000', first_name: 'Чужой', user_id: 777 } });
  assert.match(sent[0].body.text, /ваш контакт/);
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).status, 'pending');

  sent.length = 0;
  await hook(e, { message_id: 3, from: from(555), chat: chat(555), contact: { phone_number: '79991234567', first_name: 'Иван', last_name: 'Петров', user_id: 555 } });
  assert.deepEqual(sent[0].body.reply_markup, { remove_keyboard: true });
  const done = sent[1].body;
  assert.match(done.text, /Готово/);
  assert.match(done.reply_markup.inline_keyboard[0][0].url, /^https:\/\/klypix\.ru\/login\/\?tg=[A-Za-z0-9_-]{22,}$/);

  // неверный ключ опроса ничего не даёт
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey: rnd() })).json()).status, 'unknown');
  res = await post(e, '/telegram/poll', { token, pollKey });
  const data = await res.json();
  assert.ok(data.token);
  assert.equal(data.created, true);
  assert.equal(data.user.name, 'Иван Петров');
  assert.equal(data.user.provider, 'telegram');
  const row = e.DB.raw.prepare('SELECT phone, tg_username, tg_id FROM users').get();
  assert.deepEqual({ ...row }, { phone: '+79991234567', tg_username: 'ivan', tg_id: '555' });

  // одноразово: ни опрос, ни ссылка второй раз сессию не дают
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).status, 'used');
  const link = new URL(done.reply_markup.inline_keyboard[0][0].url).searchParams.get('tg');
  assert.equal((await (await post(e, '/telegram/link', { key: link })).json()).status, 'used');
});

test('бот: ссылка ?tg= из сообщения выполняет вход, повторный вход — тот же аккаунт', async () => {
  const e = env();
  async function round() {
    const token = rnd();
    const pollKey = rnd();
    await post(e, '/telegram/start', { token, pollKey });
    await hook(e, { message_id: 1, from: from(900), chat: chat(900), text: `/start ${token}` });
    sent.length = 0;
    await hook(e, { message_id: 2, from: from(900), chat: chat(900), contact: { phone_number: '+1555', first_name: 'Ann', user_id: 900 } });
    return new URL(sent[1].body.reply_markup.inline_keyboard[0][0].url).searchParams.get('tg');
  }
  const first = await (await post(e, '/telegram/link', { key: await round() })).json();
  assert.equal(first.created, true);
  const second = await (await post(e, '/telegram/link', { key: await round() })).json();
  assert.equal(second.created, false);
  assert.equal(second.user.id, first.user.id);
  const bad = await post(e, '/telegram/link', { key: rnd() });
  assert.equal(bad.status, 404);
});

test('бот: вебхук без секрета отклоняется, просроченная заявка не подтверждается', async () => {
  const e = env();
  assert.equal((await hook(e, { message_id: 1, from: from(1), chat: chat(1), text: '/start x' }, 'wrong')).status, 403);
  const token = rnd();
  const pollKey = rnd();
  await post(e, '/telegram/start', { token, pollKey });
  e.DB.raw.prepare('UPDATE tg_logins SET expires_at = 1').run();
  sent.length = 0;
  await hook(e, { message_id: 1, from: from(2), chat: chat(2), text: `/start ${token}` });
  assert.match(sent[0].body.text, /устарела/);
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).status, 'expired');
});

test('бот: заявку, открытую одним аккаунтом, не подтвердить другим', async () => {
  const e = env();
  const token = rnd();
  const pollKey = rnd();
  await post(e, '/telegram/start', { token, pollKey });
  await hook(e, { message_id: 1, from: from(10), chat: chat(10), text: `/start ${token}` });
  sent.length = 0;
  await hook(e, { message_id: 1, from: from(11), chat: chat(11), text: `/start ${token}` });
  assert.match(sent[0].body.text, /другом аккаунте/);
  await hook(e, { message_id: 2, from: from(11), chat: chat(11), contact: { phone_number: '+1', user_id: 11 } });
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).status, 'pending');
});

test('бот: /start раньше сайта — сайт дописывает ключ, чужой ключ не перезаписывает', async () => {
  const e = env();
  const token = rnd();
  await hook(e, { message_id: 1, from: from(20), chat: chat(20), text: `/start ${token}` });
  const pollKey = rnd();
  assert.equal((await post(e, '/telegram/start', { token, pollKey })).status, 200);
  assert.equal((await post(e, '/telegram/start', { token, pollKey: rnd() })).status, 409);
  assert.equal((await (await post(e, '/telegram/poll', { token, pollKey })).json()).opened, true);
});

test('бот: лимит /start на пользователя Telegram', async () => {
  const e = env();
  for (let i = 0; i < 10; i += 1) await hook(e, { message_id: i, from: from(30), chat: chat(30), text: `/start ${rnd()}` });
  sent.length = 0;
  await hook(e, { message_id: 99, from: from(30), chat: chat(30), text: `/start ${rnd()}` });
  assert.match(sent[0].body.text, /Слишком много/);
});

test('бот: setup ставит вебхук с секретом; без ключа — 403; /config отдаёт имя бота', async () => {
  const e = env();
  const denied = await post(e, '/telegram/setup', {}, { 'X-Setup-Key': 'no' });
  assert.equal(denied.status, 403);
  sent.length = 0;
  const res = await post(e, '/telegram/setup', {}, { 'X-Setup-Key': HOOK });
  const data = await res.json();
  assert.equal(data.ok, true);
  const hookCall = sent.find((m) => m.method === 'setWebhook');
  assert.equal(hookCall.body.url, 'https://auth.test/telegram/webhook');
  assert.equal(hookCall.body.secret_token, HOOK);
  const cfg = await (await worker.fetch(new Request('https://auth.test/config'), e)).json();
  assert.equal(cfg.telegramBot, 'KlypixLoginBot');
  assert.ok(!JSON.stringify(cfg).includes(HOOK));
});
