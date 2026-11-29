// Запасной путь Клипикс: Worker находит дорожки (VISIONOS) и отдаёт их байты кусками по ~10 МБ.
// Склейка видео+звук идёт в браузере пользователя (mediabunny), сервер ничего не хранит.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const CLIENT = { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', userAgent: UA, osName: 'visionOS', osVersion: '26.5.23O471', hl: 'ru', gl: 'RU' };
const CHUNK = 10 * 1024 * 1024;

function cors(origin, env) {
  const ok = String(env.ALLOWED_ORIGINS || '').split(',').includes(origin);
  return ok ? { 'access-control-allow-origin': origin, 'access-control-expose-headers': 'content-length,content-range', vary: 'origin' } : null;
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...h } });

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

async function player(vid, visitor) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA, 'x-youtube-client-name': '101', 'x-youtube-client-version': '1.02', ...(visitor ? { 'x-goog-visitor-id': visitor } : {}), origin: 'https://www.youtube.com' },
    body: JSON.stringify({ context: { client: { ...CLIENT, ...(visitor ? { visitorData: visitor } : {}) } }, videoId: vid, contentCheckOk: true, racyCheckOk: true }),
  });
  const j = await r.json();
  if (j.playabilityStatus?.status !== 'OK') {
    const e = new Error(j.playabilityStatus?.reason || j.playabilityStatus?.status || `player ${r.status}`);
    e.retry = j.playabilityStatus?.status === 'LOGIN_REQUIRED';
    throw e;
  }
  return j;
}

// YouTube отказывает части выходных IP Cloudflare. Пробуем несколько раз в одном вызове
// (подзапросы могут уйти с другого IP); клиент дополнительно повторяет весь запрос.
async function playerWithRetry(vid, visitor, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await player(vid, visitor); } catch (e) { last = e; if (!e.retry) break; }
  }
  throw last;
}

async function resolve(vid) {
  const visitor = await visitorData(vid);
  const j = await playerWithRetry(vid, visitor);
  const af = (j.streamingData?.adaptiveFormats || []).filter((f) => f.url);
  const score = (f) => (f.height || 0) * 10 + (f.mimeType.includes('avc1') ? 3 : f.mimeType.includes('vp9') ? 2 : 1);
  const v = af.filter((f) => f.mimeType.startsWith('video/') && (f.height || 0) <= 1080).sort((a, b) => score(b) - score(a))[0];
  const a = af.filter((f) => f.mimeType.startsWith('audio/') && !f.isDrc && (!f.audioTrack || f.audioTrack.audioIsDefault))
    .sort((x, y) => (y.mimeType.includes('mp4a') - x.mimeType.includes('mp4a')) || y.bitrate - x.bitrate)[0];
  if (!v || !a) throw new Error('нет подходящих дорожек');
  const pick = (f) => ({ url: f.url, itag: f.itag, size: Number(f.contentLength), mime: f.mimeType, height: f.height, width: f.width });
  return { id: vid, visitor, title: j.videoDetails?.title || vid, video: pick(v), audio: pick(a) };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin') || '';
    const h = cors(origin, env);
    if (!h) return new Response('forbidden', { status: 403 });
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...h, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
    const url = new URL(req.url);
    try {
      if (url.pathname === '/resolve') {
        const vid = youtubeId(url.searchParams.get('url') || '');
        if (!vid) return json({ error: 'Сервер пока понимает только YouTube' }, 400, h);
        return json(await resolve(vid), 200, h);
      }
      if (url.pathname === '/part') {
        // Ссылки googlevideo подписаны под IP (ip=…), а у Cloudflare выходной IP меняется между запросами.
        // Поэтому ссылку берём заново в этом же вызове и сразу качаем кусок с того же выхода.
        const vid = url.searchParams.get('id') || '';
        const itag = Number(url.searchParams.get('itag'));
        if (!/^[\w-]{11}$/.test(vid) || !itag) return json({ error: 'bad params' }, 400, h);
        const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
        const end = Math.min(start + CHUNK - 1, Number(url.searchParams.get('end')) || start + CHUNK - 1);
        const j = await playerWithRetry(vid, url.searchParams.get('visitor') || '');
        const f = (j.streamingData?.adaptiveFormats || []).find((x) => x.itag === itag && x.url);
        if (!f) return json({ error: 'itag not found' }, 404, h);
        const target = new URL(f.url);
        target.searchParams.set('range', `${start}-${end}`);
        const r = await fetch(target, { headers: { 'user-agent': UA } });
        return new Response(r.body, { status: r.status, headers: { ...h, 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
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
