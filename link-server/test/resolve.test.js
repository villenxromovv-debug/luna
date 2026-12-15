import assert from 'node:assert/strict';
import test from 'node:test';
import { signSession } from '../../auth-server/src/lib.js';
import { resetPlayerCache } from '../src/index.js';

const SECRET = 'shared-secret';
const DAY = 24 * 3600_000;

// Столько таблицы counters, сколько нужно серверу: понимает только его запросы.
function fakeDb() {
  const rows = new Map();
  const run = (sql, args) => {
    let changes = 0;
    if (/INSERT OR REPLACE/.test(sql)) {
      rows.set(args[0], { count: 1, reset_at: args[1] });
      changes = 1;
    } else if (/ON CONFLICT/.test(sql)) {
      const row = rows.get(args[0]);
      if (!row || row.reset_at <= args[2]) {
        rows.set(args[0], { count: 1, reset_at: args[1] });
        changes = 1;
      }
    } else if (/UPDATE/.test(sql)) {
      rows.get(args[0]).count += 1;
      changes = 1;
    } else if (/DELETE/.test(sql)) {
      for (const [key, row] of rows) if (row.reset_at <= args[0]) rows.delete(key);
    }
    return { meta: { changes } };
  };
  return {
    rows,
    prepare: (sql) => ({
      bind: (...args) => ({
        first: async () => (/SELECT/.test(sql) ? rows.get(args[0]) || null : null),
        run: async () => run(sql, args),
      }),
    }),
  };
}

const TRACKS = [
  { url: 'https://rr1.googlevideo.com/v', itag: 137, contentLength: '1000', mimeType: 'video/mp4; codecs="avc1.640028"', height: 1080 },
  { url: 'https://rr1.googlevideo.com/a', itag: 140, contentLength: '500', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000 },
];

// Подставной YouTube: страница видео всегда отдаётся, ответ плеера задаёт тест.
// playability — один ответ, список по очереди вызовов или функция имени клиента.
function fakeYouTube(playability) {
  const calls = { page: 0, player: 0, videos: [] };
  globalThis.fetch = async (resource, init = {}) => {
    const target = String(resource.url || resource);
    if (target.startsWith('https://www.youtube.com/watch')) {
      calls.page += 1;
      return new Response('"VISITOR_DATA":"visitor"');
    }
    if (target.startsWith('https://www.youtube.com/youtubei/v1/player')) {
      calls.player += 1;
      const body = JSON.parse(init.body);
      calls.videos.push(body.videoId);
      const answer = Array.isArray(playability)
        ? playability[Math.min(calls.player - 1, playability.length - 1)]
        : typeof playability === 'function' ? playability(body.context.client.clientName) : playability;
      return new Response(JSON.stringify({
        playabilityStatus: answer,
        streamingData: { adaptiveFormats: TRACKS },
        videoDetails: { title: 'Test' },
      }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('x', { status: 404 });
  };
  return calls;
}

async function call(db, url) {
  const { default: worker } = await import('../src/index.js');
  const { token } = await signSession(SECRET, { sub: 'u1', provider: 'email' }, 3600, Date.now());
  const request = new Request(`https://link.example${url}`, { headers: { Origin: 'https://klypix.ru', Authorization: `Bearer ${token}` } });
  const response = await worker.fetch(request, { SESSION_SECRET: SECRET, ALLOWED_ORIGINS: 'https://klypix.ru', DB: db });
  return { status: response.status, body: await response.json() };
}

test('a video YouTube has closed is a final answer; only the bot check is worth another try', async () => {
  const closed = fakeYouTube({ status: 'UNPLAYABLE', reason: 'Video unavailable' });
  resetPlayerCache();
  const first = await call(fakeDb(), '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(first.status, 502);
  assert.equal(first.body.retry, false);
  // Закрытое видео спрашивают у каждого клиента по разу (без повторов): пробуем всех подряд.
  assert.equal(closed.player, 3);

  // Закрытое видео помечено так же, как проверка на бота, но с другого адреса оно не откроется.
  const own = fakeYouTube({ status: 'LOGIN_REQUIRED', reason: 'Private video' });
  resetPlayerCache();
  const second = await call(fakeDb(), '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(second.status, 502);
  assert.equal(second.body.retry, false);
  assert.equal(own.player, 3);

  const bot = fakeYouTube({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' });
  resetPlayerCache();
  const third = await call(fakeDb(), '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(third.status, 503);
  assert.equal(third.body.retry, true);
  // Три клиента по три попытки: телефонный, VISIONOS и встроенный плеер.
  assert.equal(bot.player, 9);
  // Данные посетителя грузят клиенты, которым они нужны: VISIONOS и встроенный.
  assert.equal(bot.page, 2);
});

test('the phone client is asked first; VISIONOS is the spare wheel', async () => {
  const calls = fakeYouTube((client) => (client === 'ANDROID'
    ? { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' }
    : { status: 'OK' }));
  resetPlayerCache();
  const done = await call(fakeDb(), '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(done.status, 200);
  assert.equal(done.body.video.itag, 137);
  assert.equal(done.body.visitor, 'visitor');
  // Три попытки телефонным клиентом, затем VISIONOS с загруженными данными посетителя.
  assert.equal(calls.player, 4);
  assert.equal(calls.page, 1);
});

test('the daily norm counts the videos that were found, once each, and not the attempts', async () => {
  const OK = { status: 'OK' };
  fakeYouTube(OK);
  resetPlayerCache();
  const db = fakeDb();
  const watch = (id) => `/resolve?url=https://www.youtube.com/watch?v=${id}`;

  const one = await call(db, watch('jNQXAC9IVRw'));
  assert.equal(one.status, 200);
  assert.equal(one.body.title, 'Test');
  assert.equal(one.body.video.itag, 137);
  assert.equal(db.rows.get('link:u1').count, 1);

  // То же видео ещё раз, пусть даже с проверкой на бота, — норма не растёт.
  assert.equal((await call(db, watch('jNQXAC9IVRw'))).status, 200);
  fakeYouTube({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' });
  resetPlayerCache();
  assert.equal((await call(db, watch('jNQXAC9IVRw'))).status, 503);
  assert.equal(db.rows.get('link:u1').count, 1);

  // Не найденное видео норму не расходует.
  fakeYouTube({ status: 'UNPLAYABLE', reason: 'Video unavailable' });
  resetPlayerCache();
  assert.equal((await call(db, watch('BaW_jenozKc'))).status, 502);
  assert.equal(db.rows.get('link:u1').count, 1);

  // Как только оно нашлось — посчиталось один раз.
  fakeYouTube(OK);
  resetPlayerCache();
  assert.equal((await call(db, watch('BaW_jenozKc'))).status, 200);
  assert.equal(db.rows.get('link:u1').count, 2);
});

test('past the norm a new video is refused before any work; an old one is still allowed', async () => {
  const db = fakeDb();
  db.rows.set('link:u1', { count: 60, reset_at: Date.now() + DAY });
  const yt = fakeYouTube({ status: 'OK' });
  resetPlayerCache();
  const refused = await call(db, '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, 'limit');
  assert.equal(yt.page, 0);
  // Видео, которое уже просили сегодня, можно попросить снова — например, повторить после сбоя.
  db.rows.set('link:u1:jNQXAC9IVRw', { count: 1, reset_at: Date.now() + DAY });
  assert.equal((await call(db, '/resolve?url=https://www.youtube.com/watch?v=jNQXAC9IVRw')).status, 200);
  assert.equal(db.rows.get('link:u1').count, 60);
});
