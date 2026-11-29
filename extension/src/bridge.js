import { Innertube } from 'youtubei.js/web';
import { muxAV } from './mux.js';

const ALLOWED = [/^https:\/\/(www\.)?klypix\.ru$/, /^https:\/\/klypix\.khrom\.space$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const params = new URLSearchParams(location.hash.slice(1));
const id = params.get('id');
const pageUrl = params.get('url');
const origin = params.get('origin');
const MAX = 2 * 1024 * 1024 * 1024;

function post(msg, transfer) {
  if (!ALLOWED.some((r) => r.test(origin))) return;
  window.parent.postMessage({ source: 'klypix-ext', id, ...msg }, origin, transfer);
}
const progress = (stage, loaded = 0, total = 0) => post({ type: 'progress', stage, loaded, total });

function youtubeId(u) {
  const url = new URL(u);
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') return url.pathname.split('/')[1];
  if (host === 'youtube.com') {
    if (url.pathname === '/watch') return url.searchParams.get('v');
    return url.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/)?.[1];
  }
  return null;
}

// Качаем кусками по 8 МБ: googlevideo режет скорость на длинных одиночных запросах.
async function rangedDownload(url, total, { rangeParam = false, headers = {} } = {}) {
  const parts = [];
  let got = 0;
  const step = 8 << 20;
  if (!total) {
    const r = await fetch(url, { headers, credentials: 'include' });
    if (!r.ok) throw new Error(`Сервер видео ответил ${r.status}`);
    const reader = r.body.getReader();
    const len = Number(r.headers.get('content-length')) || 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.byteLength; if (got > MAX) throw new Error('Файл больше 2 ГБ'); progress('download', got, len); }
    return { blob: new Blob(parts), type: r.headers.get('content-type') || 'video/mp4' };
  }
  if (total > MAX) throw new Error('Файл больше 2 ГБ');
  while (got < total) {
    const end = Math.min(got + step, total) - 1;
    const r = rangeParam
      ? await fetch(`${url}&range=${got}-${end}`, { headers })
      : await fetch(url, { headers: { ...headers, Range: `bytes=${got}-${end}` } });
    if (!r.ok) throw new Error(`Сервер видео ответил ${r.status} на ${got} байте`);
    const buf = await r.arrayBuffer();
    parts.push(buf); got += buf.byteLength;
    progress('download', got, total);
  }
  return { blob: new Blob(parts), type: 'video/mp4' };
}

const VISION_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const VISION_CTX = { client: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', userAgent: VISION_UA, osName: 'visionOS', osVersion: '26.5.23O471', hl: 'ru', gl: 'RU' } };

// Клиент VISIONOS (так сейчас делает yt-dlp по умолчанию): прямые ссылки, без PO-токена и без JS-плеера.
async function visitorData(vid) {
  // Как yt-dlp: сначала страница ролика, из неё VISITOR_DATA. Без него YouTube быстрее включает «докажите, что не бот».
  const html = await (await fetch(`https://www.youtube.com/watch?v=${vid}&bpctr=9999999999&has_verified=1`, { credentials: 'omit' })).text();
  return html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || '';
}

async function playerVisionOS(vid) {
  const visitor = await visitorData(vid).catch(() => '');
  const context = { client: { ...VISION_CTX.client, ...(visitor ? { visitorData: visitor } : {}) } };
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST', credentials: 'omit',
    headers: { 'content-type': 'application/json', 'x-youtube-client-name': '101', 'x-youtube-client-version': '1.02', ...(visitor ? { 'x-goog-visitor-id': visitor } : {}) },
    body: JSON.stringify({ context, videoId: vid, contentCheckOk: true, racyCheckOk: true }),
  });
  if (!r.ok) throw new Error(`player ${r.status}`);
  const j = await r.json();
  if (j.playabilityStatus?.status !== 'OK') throw new Error(j.playabilityStatus?.reason || j.playabilityStatus?.status || 'недоступно');
  return j;
}

function pickFormats(af, maxH = 1080) {
  const vids = af.filter((f) => f.mimeType.startsWith('video/') && f.url && (f.height || 0) <= maxH);
  const score = (f) => (f.height || 0) * 10 + (f.mimeType.includes('avc1') ? 3 : f.mimeType.includes('vp9') ? 2 : f.mimeType.includes('av01') ? 1 : 0);
  vids.sort((a, b) => score(b) - score(a) || (b.bitrate || 0) - (a.bitrate || 0));
  const v = vids[0];
  const auds = af.filter((f) => f.mimeType.startsWith('audio/') && f.url && !f.isDrc && (!f.audioTrack || f.audioTrack.audioIsDefault));
  // В mp4 удобнее AAC; opus тоже кладётся в mp4.
  auds.sort((a, b) => (b.mimeType.includes('mp4a') - a.mimeType.includes('mp4a')) || (b.bitrate || 0) - (a.bitrate || 0));
  return { v, a: auds[0] };
}

async function ranged(url, total, onBytes) {
  const parts = []; let got = 0; const step = 10 << 20; // ~10 МБ: так googlevideo не душит скорость
  while (got < total) {
    const end = Math.min(got + step, total) - 1;
    let r, tries = 0;
    for (;;) { r = await fetch(`${url}&range=${got}-${end}`, { credentials: 'omit' }); if (r.ok || ++tries >= 3) break; await new Promise((s) => setTimeout(s, 800 * tries)); }
    if (!r.ok) throw new Error(`googlevideo ${r.status} на ${got} байте`);
    const buf = await r.arrayBuffer(); parts.push(buf); got += buf.byteLength; onBytes(buf.byteLength);
  }
  return parts;
}

async function fromYouTube(vid) {
  progress('resolve');
  const errors = [];
  try {
    const j = await playerVisionOS(vid);
    const { v, a } = pickFormats(j.streamingData?.adaptiveFormats || []);
    if (!v || !a) throw new Error('нет подходящих дорожек');
    const total = Number(v.contentLength) + Number(a.contentLength);
    if (total > MAX) throw new Error('Файл больше 2 ГБ');
    let loaded = 0; const onBytes = (n) => { loaded += n; progress('download', loaded, total); };
    const [vb, ab] = await Promise.all([ranged(v.url, Number(v.contentLength), onBytes), ranged(a.url, Number(a.contentLength), onBytes)]);
    progress('mux', 0, 1);
    const blob = await muxAV(vb, ab, (x) => progress('mux', x, 1));
    const title = j.videoDetails?.title || vid;
    return { blob, name: `${title}.mp4`, type: 'video/mp4', meta: { client: 'VISIONOS', height: v.height, width: v.width, vcodec: v.mimeType, acodec: a.mimeType, title } };
  } catch (e) { errors.push(`VISIONOS: ${e.message}`); }
  // Запасной путь: youtubei.js ANDROID, готовый mp4 (обычно 360p).
  try {
    const yt = await Innertube.create({ retrieve_player: false, generate_session_locally: true, fetch: (i, init) => fetch(i, init) });
    const info = await yt.getBasicInfo(vid, { client: 'ANDROID' });
    const f = info.chooseFormat({ type: 'video+audio', quality: 'best', format: 'mp4' });
    const total = Number(f.content_length) || Number((await fetch(f.url, { method: 'HEAD' })).headers.get('content-length'));
    let loaded = 0;
    const blob = new Blob(await ranged(f.url, total, (n) => { loaded += n; progress('download', loaded, total); }));
    return { blob, name: `${info.basic_info.title || vid}.mp4`, type: 'video/mp4', meta: { client: 'ANDROID', height: f.height, fallback: true } };
  } catch (e) { errors.push(`ANDROID: ${e.message}`); }
  throw new Error('YouTube не отдал видео. ' + errors.join(' | '));
}

async function fromTikTok(u) {
  progress('resolve');
  const html = await (await fetch(u, { credentials: 'include' })).text();
  const m = html.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)<\/script>/s);
  if (!m) throw new Error('TikTok не отдал данные страницы');
  const data = JSON.parse(m[1]);
  const item = data.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
  const src = item?.video?.playAddr || item?.video?.downloadAddr;
  if (!src) throw new Error('В TikTok нет ссылки на видео (возможно, нужен вход)');
  const { blob, type } = await rangedDownload(src, 0);
  return { blob, name: `tiktok-${item.id}.mp4`, type };
}

async function fromInstagram(u) {
  progress('resolve');
  const html = await (await fetch(u, { credentials: 'include' })).text();
  const m = html.match(/"video_url":"([^"]+)"/) || html.match(/<meta property="og:video" content="([^"]+)"/);
  if (!m) throw new Error('Instagram не отдал видео: войдите в instagram.com в этом браузере и попробуйте снова');
  const src = JSON.parse(`"${m[1]}"`).replace(/&amp;/g, '&');
  const { blob, type } = await rangedDownload(src, 0);
  return { blob, name: 'reel.mp4', type };
}

async function fromVK(u) {
  progress('resolve');
  const id = u.match(/(?:video|clip)(-?\d+_\d+)/)?.[1];
  if (!id) throw new Error('Не понял ссылку VK');
  // Тот же запрос, что делает yt-dlp: al_video.php?act=show. Куки vk.com пользователя уходят сами.
  const r = await fetch('https://vk.com/al_video.php?act=show', {
    method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'XMLHttpRequest' },
    body: new URLSearchParams({ act: 'show', video: id, al: '1' }),
  });
  const text = await r.text();
  const j = JSON.parse(text.replace(/^<!--/, ''));
  const [code, payload] = j.payload || [];
  if (String(code) === '3') throw new Error('VK просит войти: откройте vk.com в этом браузере и войдите');
  const params = payload?.[payload.length - 1]?.player?.params?.[0] || {};
  const urls = Object.entries(params).filter(([k, v]) => /^(url|cache)\d+$/.test(k) && typeof v === 'string')
    .map(([k, v]) => ({ q: +k.match(/\d+/)[0], u: v.startsWith('//') ? 'https:' + v : v })).filter((x) => x.q <= 1080);
  urls.sort((a, b) => b.q - a.q);
  if (!urls.length) throw new Error('VK не отдал mp4 (видео закрыто или только HLS)');
  const { blob, type } = await rangedDownload(urls[0].u, 0);
  return { blob, name: `vk-${id}-${urls[0].q}p.mp4`, type, meta: { height: urls[0].q } };
}

async function resolve(u) {
  const host = new URL(u).hostname.replace(/^www\.|^m\./, '');
  const vid = youtubeId(u);
  if (vid) return fromYouTube(vid);
  if (host.endsWith('tiktok.com')) return fromTikTok(u);
  if (host.endsWith('instagram.com')) return fromInstagram(u);
  if (host.endsWith('vk.com') || host.endsWith('vkvideo.ru') || host.endsWith('vk.ru')) return fromVK(u);
  throw new Error('Этот сайт пока не поддерживается. Загрузите файл.');
}

(async () => {
  try {
    if (!ALLOWED.some((r) => r.test(origin))) throw new Error('bad origin');
    const res = await resolve(pageUrl);
    post({ type: 'done', blob: res.blob, name: res.name, mime: res.type, meta: res.meta || {} });
  } catch (e) {
    post({ type: 'error', message: String(e?.message || e) });
  }
})();
