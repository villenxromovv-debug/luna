// Запасной путь Клипикс: Worker находит дорожки YouTube и отдаёт их байты кусками по ~10 МБ.
// Склейка видео+звук идёт в браузере пользователя (mediabunny), сервер ничего не хранит.
// Пускает только вошедших: сессия подписана тем же секретом, что и в Worker klypix-auth.
import { verifySession } from './session.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
// Чем спрашивать плеер YouTube. «Телефонное приложение» (ANDROID) с выходных адресов Cloudflare
// не попадает в проверку «вы не робот»: проба 15.12 дала 11 успешных разборов из 11, тогда как
// VISIONOS отказывал примерно в половине запусков. VISIONOS остаётся запасным.
const CLIENTS = [
  {
    name: 'ANDROID', number: '3', version: '20.10.38', visitor: false,
    userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
    fields: { androidSdkVersion: 30, osName: 'Android', osVersion: '11', platform: 'MOBILE' },
  },
  {
    name: 'VISIONOS', number: '101', version: '1.02', visitor: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    fields: { deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471' },
  },
  // Плеер «страницы с роликом внутри чужого сайта»: отдельная очередь у YouTube,
  // у встраиваемых видео часто проходит даже когда остальным адрес не пропускают.
  {
    name: 'WEB_EMBEDDED_PLAYER', number: '56', version: '1.20250310.01.00', visitor: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    fields: {},
    embed: true,
  },
];
const CHUNK = 10 * 1024 * 1024;
// Один /part может тянуть весь трек сплошным потоком: чем меньше запросов к плееру,
// тем дольше YouTube терпит наш адрес. Поток идёт через Worker без буферизации.
const PART_MAX = 512 * 1024 * 1024;
const DAY = 24 * 3600_000;
// Суточные лимиты. Бесплатный план — 100 000 запросов и 100 000 записей в D1 в сутки.
const LIMITS = { userVideos: 60, allVideos: 1500, allParts: 60_000 };

function cors(origin, env) {
  const ok = String(env.ALLOWED_ORIGINS || '').split(',').includes(origin);
  return ok ? {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'authorization',
    'access-control-expose-headers': 'content-length,content-range',
    vary: 'origin',
  } : null;
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...h } });

// Счётчик за окно (таблица counters базы входа). Без привязки к базе лимитов нет — так устроен локальный запуск.
async function bump(env, key, limit, windowMs) {
  if (!env.DB) return true;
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

// Сколько раз ключ срабатывал за текущее окно.
async function count(env, key) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare('SELECT count, reset_at FROM counters WHERE key = ?').bind(key).first();
  return row && row.reset_at > Date.now() ? row.count : 0;
}

// true, если этот запрос первым отметил ключ за окно (параллельный запрос тот же ключ уже занять не сможет).
async function firstTime(env, key, windowMs) {
  if (!env.DB) return true;
  const now = Date.now();
  const result = await env.DB.prepare('INSERT INTO counters (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = excluded.reset_at WHERE counters.reset_at <= ?')
    .bind(key, now + windowMs, now).run();
  return result.meta.changes > 0;
}

function youtubeId(u) {
  try {
    const url = new URL(u); const host = url.hostname.replace(/^(www|m|music)\./, '');
    if (host === 'youtu.be') return url.pathname.split('/')[1];
    if (host === 'youtube.com') return url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/)?.[1];
  } catch {}
  return null;
}

async function visitorData(vid) {
  const html = await (await fetch(`https://www.youtube.com/watch?v=${vid}&bpctr=9999999999&has_verified=1`, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'accept-language': 'ru,en;q=0.8' } })).text();
  return html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || '';
}

async function player(vid, client, visitor) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': client.userAgent, 'x-youtube-client-name': client.number, 'x-youtube-client-version': client.version, ...(visitor ? { 'x-goog-visitor-id': visitor } : {}), origin: 'https://www.youtube.com' },
    body: JSON.stringify({ context: { client: { clientName: client.name, clientVersion: client.version, userAgent: client.userAgent, hl: 'ru', gl: 'RU', ...client.fields, ...(visitor ? { visitorData: visitor } : {}) } }, videoId: vid, contentCheckOk: true, racyCheckOk: true, ...(client.embed ? { thirdParty: { embedUrl: 'https://klypix.ru/' } } : {}) }),
  });
  const j = await r.json();
  if (j.playabilityStatus?.status !== 'OK') {
    const e = new Error(j.playabilityStatus?.reason || j.playabilityStatus?.status || `player ${r.status}`);
    // Повторять есть смысл только при проверке на бота: закрытое видео не откроется с другого IP.
    e.retry = j.playabilityStatus?.status === 'LOGIN_REQUIRED' && !/private/i.test(String(j.playabilityStatus?.reason || ''));
    throw e;
  }
  return j;
}

// YouTube отказывает части выходных IP Cloudflare. Пробуем несколько раз в одном вызове
// (подзапросы могут уйти с другого IP); клиент дополнительно повторяет весь запрос.
async function playerWithRetry(vid, client, visitor, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await player(vid, client, visitor); } catch (e) { last = e; if (!e.retry) break; }
  }
  throw last;
}

// Разбор держим минуту в памяти isolator: куски одного видео приходят подряд, и без кэша
// каждый кусок дёргал плеер заново — по 80+ вызовов на длинное видео, за это YouTube и флагает IP.
const PLAYER_TTL = 60_000;
const playerCache = new Map();
/** Для тестов: между сценариями с одним и тем же видео кэш должен быть пуст. */
export function resetPlayerCache() {
  playerCache.clear();
}
function cachedPlayer(vid, client, visitor, fresh = false) {
  const key = `${vid}|${client.name}|${visitor}`;
  if (!fresh) {
    const hit = playerCache.get(key);
    if (hit && hit.until > Date.now()) return hit.promise;
  } else {
    playerCache.delete(key);
  }
  const promise = playerWithRetry(vid, client, visitor)
    .then((j) => { setTimeout(() => { if (playerCache.get(key)?.promise === promise) playerCache.delete(key); }, PLAYER_TTL); return j; })
    .catch((e) => { setTimeout(() => { if (playerCache.get(key)?.promise === promise) playerCache.delete(key); }, 5_000); throw e; });
  playerCache.set(key, { promise, until: Date.now() + PLAYER_TTL });
  return promise;
}

// Виды запроса куска. googlevideo за раз отсчитывает лишь несколько десятков МБ от начала,
// поэтому падение лечится свежим URL и другим видом запроса, а не бесконечным повтором.
const rangeShapes = [
  (url, start, end, agent) => ({ headers: { 'user-agent': agent, range: `bytes=${start}-${end}` } }),
  (url, start, end, agent) => { const x = new URL(url); x.searchParams.set('range', `${start}-${end}`); x.searchParams.set('ratebypass', 'yes'); return { headers: { 'user-agent': agent } }; },
  (url, start, end, agent) => { const x = new URL(url); x.searchParams.set('range', `${start}-${end}`); return { headers: { 'user-agent': agent } }; },
];

function tracks(vid, visitor, j) {
  const af = (j.streamingData?.adaptiveFormats || []).filter((f) => f.url);
  const score = (f) => (f.height || 0) * 10 + (f.mimeType.includes('avc1') ? 3 : f.mimeType.includes('vp9') ? 2 : 1);
  const v = af.filter((f) => f.mimeType.startsWith('video/') && (f.height || 0) <= 1080).sort((a, b) => score(b) - score(a))[0];
  const a = af.filter((f) => f.mimeType.startsWith('audio/') && !f.isDrc && (!f.audioTrack || f.audioTrack.audioIsDefault))
    .sort((x, y) => (y.mimeType.includes('mp4a') - x.mimeType.includes('mp4a')) || y.bitrate - x.bitrate)[0];
  if (!v || !a) throw new Error('нет подходящих дорожек');
  const pick = (f) => ({ url: f.url, itag: f.itag, size: Number(f.contentLength), mime: f.mimeType, height: f.height, width: f.width });
  return { id: vid, visitor, title: j.videoDetails?.title || vid, video: pick(v), audio: pick(a) };
}

async function resolve(vid) {
  let last;
  // Клиенты идут по порядку; на отказе пробуем следующего: у YouTube разное отношение
  // к разным клиентам, и «окончательный» для одного — не значит окончательный для всех.
  for (const client of CLIENTS) {
    const visitor = client.visitor ? await visitorData(vid).catch(() => '') : '';
    try {
      return tracks(vid, visitor, await cachedPlayer(vid, client, visitor));
    } catch (e) { last = e; }
  }
  throw last;
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin') || '';
    const h = cors(origin, env);
    if (!h) return new Response('forbidden', { status: 403 });
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...h, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
    const url = new URL(req.url);
    try {
      const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      const claims = await verifySession(env.SESSION_SECRET, token);
      if (!claims?.sub) return json({ error: 'Нужен вход в Klypix', code: 'auth' }, 401, h);
      if (url.pathname === '/resolve') {
        const vid = youtubeId(url.searchParams.get('url') || '');
        if (!vid) return json({ error: 'Сервер пока понимает только YouTube' }, 400, h);
        // Норма пользователя считает разные видео и только те, что нашлись: повторы из-за проверки на бота её не съедают.
        const mark = `link:${claims.sub}:${vid}`;
        const counted = (await count(env, mark)) > 0;
        if (!counted && (await count(env, `link:${claims.sub}`)) >= LIMITS.userVideos) {
          return json({ error: 'Слишком много видео за сутки. Продолжите завтра.', code: 'limit' }, 429, h);
        }
        if (!(await bump(env, 'link:all', LIMITS.allVideos, DAY))) {
          return json({ error: 'Сервер ссылок перегружен. Попробуйте позже или поставьте расширение.', code: 'limit' }, 503, h);
        }
        if (Math.random() < 0.02) await env.DB?.prepare('DELETE FROM counters WHERE reset_at <= ?').bind(Date.now()).run();
        const info = await resolve(vid);
        if (!counted && (await firstTime(env, mark, DAY))) {
          if (!(await bump(env, `link:${claims.sub}`, LIMITS.userVideos, DAY))) {
            return json({ error: 'Слишком много видео за сутки. Продолжите завтра.', code: 'limit' }, 429, h);
          }
        }
        return json(info, 200, h);
      }
      if (url.pathname === '/preview') {
        // Название для превью в студии: обложка у браузера своя (i.ytimg.com без API).
        // Сначала пробуем дешёвый oEmbed — он не трогает плеер и не тратит его репутацию.
        const vid = youtubeId(url.searchParams.get('url') || '');
        if (!vid) return json({ error: 'Сервер пока понимает только YouTube' }, 400, h);
        if (!(await bump(env, `link:preview:${claims.sub}`, 300, DAY))) {
          return json({ error: 'Слишком много превью за сутки. Продолжите завтра.', code: 'limit' }, 429, h);
        }
        const oembed = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${vid}`)}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
        if (oembed?.ok) {
          const data = await oembed.json().catch(() => ({}));
          if (data.title) return json({ title: String(data.title).slice(0, 200), author: data.author_name || '', thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` }, 200, h);
        }
        const info = await resolve(vid);
        return json({ title: info.title, thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` }, 200, h);
      }
      if (url.pathname === '/part' || url.pathname === '/chunk') {
        if (!(await bump(env, 'link:parts', LIMITS.allParts, DAY))) {
          return json({ error: 'Дневной лимит сервера ссылок исчерпан. Продолжите завтра или поставьте расширение.', code: 'limit' }, 429, h);
        }
      }
      if (url.pathname === '/part') {
        // Ссылки googlevideo подписаны под IP (ip=…), а у Cloudflare выходной IP меняется между запросами.
        // Поэтому ссылку берём заново в этом же вызове и сразу качаем кусок с того же выхода;
        // если выходной адрес всё же сменился (403), повторяем с новым разбором.
        const vid = url.searchParams.get('id') || '';
        const itag = Number(url.searchParams.get('itag'));
        if (!/^[\w-]{11}$/.test(vid) || !itag) return json({ error: 'bad params' }, 400, h);
        const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
        const end = Math.min(start + PART_MAX - 1, Number(url.searchParams.get('end')) || start + CHUNK - 1);
        // Ищем дорожку теми же клиентами, каким она находилась: наборы itag'ов у них разные.
        // Плеер кэшируется: на видео уходит один вызов плеера, а не один на каждый кусок.
        // Падение куска лечится так: свежий URL плеера, затем другой вид запроса диапазона.
        const wanted = url.searchParams.get('visitor') || '';
        let part = null;
        let lastError = null;
        for (let attempt = 0; attempt < 4 && !part; attempt += 1) {
          const shape = rangeShapes[attempt % rangeShapes.length];
          for (const client of CLIENTS) {
            try {
              const j = await cachedPlayer(vid, client, client.visitor ? wanted : '', attempt > 0);
              const match = (j.streamingData?.adaptiveFormats || []).find((x) => x.itag === itag && x.url);
              if (!match) continue;
              const target = new URL(match.url);
              const r = await fetch(target, shape(match.url, start, end, client.userAgent)).catch((e) => { lastError = e; return null; });
              if (r && r.ok) {
                part = new Response(r.body, { status: r.status, headers: { ...h, 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
              } else if (r) {
                lastError = new Error(`googlevideo ${r.status}`);
                await r.body?.cancel().catch(() => {});
              }
              if (part) break;
            } catch (e) { lastError = e; if (!e.retry) break; }
          }
        }
        if (!part) return json({ error: lastError ? String(lastError.message || lastError) : 'chunk failed' }, lastError?.retry ? 503 : 502, h);
        return part;
      }
      if (url.pathname === '/chunk') {
        const target = new URL(url.searchParams.get('u') || '');
        if (target.protocol !== 'https:' || !target.hostname.endsWith('.googlevideo.com')) return json({ error: 'bad host' }, 400, h);
        const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
        const end = Math.min(start + CHUNK - 1, Number(url.searchParams.get('end')) || start + CHUNK - 1);
        target.searchParams.set('range', `${start}-${end}`);
        const r = await fetch(target, { headers: { 'user-agent': UA } });
        return new Response(r.body, { status: r.status, headers: { ...h, 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
      }
      return json({ ok: true }, 200, h);
    } catch (e) {
      return json({ error: String(e.message || e), retry: Boolean(e.retry) }, e.retry ? 503 : 502, h);
    }
  },
};
