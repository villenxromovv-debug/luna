// Модуль студии (web/src/link.js): ссылка -> расширение -> сервер -> файл.

/** Что умеет сервер ссылок. Клипы Twitch качает сам браузер, остальные сайты — расширение. */
export const SERVER_SITES = new Set(['youtube']);

const SITE_NAMES = { youtube: 'YouTube', twitch: 'Twitch', tiktok: 'TikTok', vk: 'VK', instagram: 'Instagram' };

/** Слаг клипа из ссылки: clips.twitch.tv/<slug>, ?clip=<slug> или twitch.tv/<канал>/clip/<slug>. */
export function twitchClipSlug(input) {
  try {
    const url = new URL(String(input || '').trim());
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'clips.twitch.tv') return url.searchParams.get('clip') || url.pathname.split('/').filter(Boolean)[0] || '';
    if (host === 'twitch.tv') {
      const parts = url.pathname.split('/').filter(Boolean);
      const at = parts.indexOf('clip');
      return at >= 0 ? parts[at + 1] || '' : '';
    }
  } catch { /* не ссылка */ }
  return '';
}

/** Разбирает ссылку: сайт и нормализованный адрес. Не ссылка на видео — site: null. */
export function linkHost(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch {
    return { site: null, url: '' };
  }
  if (!/^https?:$/.test(url.protocol)) return { site: null, url: '' };
  const host = url.hostname.replace(/^(www|m|music)\./, '').toLowerCase();
  let site = null;
  if (host === 'youtu.be' || host === 'youtube.com') site = 'youtube';
  else if (host === 'clips.twitch.tv' || host === 'twitch.tv') site = twitchClipSlug(url.href) ? 'twitch' : null;
  else if (host.endsWith('tiktok.com')) site = 'tiktok';
  else if (host.endsWith('vk.com') || host.endsWith('vkvideo.ru') || host.endsWith('vk.ru')) site = 'vk';
  else if (host.endsWith('instagram.com')) site = 'instagram';
  return { site, url: url.href };
}

export const siteName = (site) => SITE_NAMES[site] || site;

/** Имя файла из названия ролика: без символов, запрещённых в файловых системах. */
export function safeName(value, fallback = 'video') {
  const name = String(value || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  return name || fallback;
}

/** Диапазоны по `step` байт: сервер отдаёт не больше 10 МБ за запрос. */
export function rangesFor(size, step = 10 * 1024 * 1024) {
  const ranges = [];
  for (let start = 0; start < size; start += step) ranges.push([start, Math.min(start + step, size) - 1]);
  return ranges;
}

/* ---------- Расширение браузера: качает видео с устройства пользователя ---------- */

const EXT_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//;
let extVersion = typeof document !== 'undefined' ? document.documentElement.dataset.klypixExt || null : null;

if (typeof window !== 'undefined') {
  window.addEventListener('message', (event) => {
    if (event.source === window && event.data?.source === 'klypix-ext' && event.data.type === 'ready') {
      extVersion = event.data.version;
    }
  });
}

export const extensionVersion = () => extVersion
  || (typeof document !== 'undefined' && document.documentElement.dataset.klypixExt)
  || null;

export const pingExtension = () => window.postMessage({ source: 'klypix-page', type: 'ping' }, location.origin);

/** Небольшая пауза, чтобы расширение успело объявить о себе, если оно есть. */
export function extensionReady(timeout = 800) {
  extVersion = extensionVersion();
  if (extVersion) return Promise.resolve(extVersion);
  pingExtension();
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => (extVersion || Date.now() - started > timeout ? resolve(extVersion) : setTimeout(tick, 50));
    tick();
  });
}

export function requestLink(url, onProgress = () => {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const data = event.data;
      if (!data || data.source !== 'klypix-ext' || data.id !== id) return;
      if (!EXT_ORIGIN.test(event.origin)) return;
      if (data.type === 'progress') onProgress(data);
      if (data.type === 'error') {
        window.removeEventListener('message', onMessage);
        reject(new Error(data.message));
      }
      if (data.type === 'done') {
        window.removeEventListener('message', onMessage);
        resolve(new File([data.blob], safeName(data.name, 'video.mp4'), { type: data.mime || 'video/mp4' }));
      }
    };
    window.addEventListener('message', onMessage);
    window.postMessage({ source: 'klypix-page', type: 'fetch', id, url }, location.origin);
  });
}

/* ---------- Сервер ссылок: отдаёт куски, склейка видео и звука — здесь же в браузере ---------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CHUNK = 10 * 1024 * 1024;

function sessionError(message) {
  const error = new Error(message);
  error.code = 'auth';
  return error;
}

export async function requestViaServer(url, server, { token, onProgress = () => {}, fetchImpl = (...args) => fetch(...args) } = {}) {
  if (!token) throw sessionError('Сессия закончилась. Войдите снова и повторите.');
  const headers = { Authorization: `Bearer ${token}` };
  // YouTube отказывает части выходных IP Cloudflare («подтвердите, что вы не бот»): каждый новый
  // запрос может уйти с другого IP, поэтому просто пробуем ещё раз.
  let info = null;
  let lastError = '';
  for (let attempt = 0; attempt < 10 && !info; attempt += 1) {
    if (attempt) await sleep(Math.min(300 + 250 * attempt, 2000));
    try {
      const response = await fetchImpl(`${server}/resolve?url=${encodeURIComponent(url)}`, { headers, signal: AbortSignal.timeout(25_000) });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.video) info = data;
      else {
        if (response.status === 401) throw sessionError('Сессия закончилась. Войдите снова и повторите.');
        lastError = data.error || `Сервер ответил ${response.status}`;
        // 400/403/429 и окончательный отказ сервера (retry: false — видео закрыто или его нет) повторять бессмысленно.
        if (response.status === 400 || response.status === 403 || response.status === 429 || data.retry === false) break;
      }
    } catch (error) {
      if (error.code === 'auth') throw error;
      lastError = error.message;
    }
  }
  if (!info) throw new Error(lastError || 'Сервер не нашёл видео');
  const total = Number(info.video.size) + Number(info.audio.size);
  // Студия держит файл в памяти устройства: гигантским роликам она не место — говорим честно сразу.
  if (total > 2 * 1024 * 1024 * 1024) {
    throw new Error(`Видео слишком большое для браузера (${(total / 1073741824).toFixed(1)} ГБ). Возьмите ролик покороче или в более низком качестве.`);
  }
  let loaded = 0;
  const partUrl = (track, start, end) => (info.id && track.itag
    ? `${server}/part?id=${info.id}&itag=${track.itag}&visitor=${encodeURIComponent(info.visitor || '')}&start=${start}&end=${end}`
    : `${server}/chunk?u=${encodeURIComponent(track.url)}&start=${start}&end=${end}`);
  // Кусками по 10 МБ: большие диапазоны googlevideo с облачных адресов душит
  // (8 МБ — секунда, 32 МБ — виснет), а мелкие идёт стабильно.
  const grab = async (track) => {
    const ranges = rangesFor(Number(track.size), CHUNK);
    const parts = new Array(ranges.length);
    let next = 0;
    const worker = async () => {
      while (next < ranges.length) {
        const index = next++;
        const [start, end] = ranges[index];
        let buffer = null;
        let status = 0;
        for (let attempt = 0; attempt < 8 && !buffer; attempt += 1) {
          if (attempt) await sleep(300 * attempt);
          try {
            const response = await fetchImpl(partUrl(track, start, end), { headers, signal: AbortSignal.timeout(90_000) });
            status = response.status;
            if (response.status === 401) throw sessionError('Сессия закончилась. Войдите снова и повторите.');
            const type = response.headers.get('content-type') || '';
            if (response.ok && !type.includes('json')) {
              const bytes = await response.arrayBuffer();
              if (bytes.byteLength === end - start + 1) buffer = bytes;
            }
          } catch (error) {
            if (error.code === 'auth') throw error;
            status = -1;
          }
        }
        if (!buffer) throw new Error(`Кусок ${index + 1} из ${ranges.length} не скачался (${status})`);
        parts[index] = buffer;
        loaded += buffer.byteLength;
        onProgress({ stage: 'download', loaded, total });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return parts;
  };
  const [video, audio] = await Promise.all([grab(info.video), grab(info.audio)]);
  onProgress({ stage: 'mux' });
  const { muxAV } = await import('./mux.js');
  const blob = await muxAV(video, audio);
  return new File([blob], `${safeName(info.title, 'video')}.mp4`, { type: 'video/mp4' });
}

/* ---------- Клипы Twitch: качает сам браузер, сервер и расширение не нужны ---------- */

// Публичный ключ сайта Twitch (тем же ключом пользуется сам twitch.tv), API открыт браузеру:
// проверено пробой 15.12 — префлайт разрешает client-id, байты клипа отдаются любому источнику.
const TWITCH_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa';
const TWITCH_CLIP_QUERY = '2db6a3b20eabf510bd3cf465ae2408834b59eb6b8af89ca73ab1486cacecfb63';

function downloadError(message) {
  const error = new Error(message);
  error.needsFile = true;
  return error;
}

export async function fetchTwitchClip(url, { onProgress = () => {}, fetchImpl = (...args) => fetch(...args) } = {}) {
  const slug = twitchClipSlug(url);
  if (!slug) throw downloadError('Это не ссылка на клип Twitch');
  const response = await fetchImpl('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'client-id': TWITCH_CLIENT },
    body: JSON.stringify([{ operationName: 'ShareClipRenderStatus', variables: { slug }, extensions: { persistedQuery: { version: 1, sha256Hash: TWITCH_CLIP_QUERY } } }]),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => ({}));
  const clip = data?.[0]?.data?.clip;
  const quality = clip?.assets?.[0]?.videoQualities?.find((one) => one.sourceURL);
  const access = clip?.playbackAccessToken;
  if (!clip || !quality || !access?.signature) throw downloadError('Клип недоступен: возможно, он удалён или ссылка не на клип');
  const address = new URL(quality.sourceURL);
  address.searchParams.set('sig', access.signature);
  address.searchParams.set('token', access.value || '');
  // Клип — уже готовый MP4 со звуком: качаем кусками прямо с серверов Amazon CloudFront.
  const probe = await fetchImpl(address, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(30_000) });
  if (!probe.ok && probe.status !== 206) throw downloadError(`Twitch ответил ${probe.status}`);
  const size = Number((probe.headers.get('content-range') || '').split('/')[1]) || 0;
  const parts = [];
  let loaded = 0;
  for (const [start, end] of rangesFor(size || 64 * 1024 * 1024, 8 * 1024 * 1024)) {
    const part = await fetchImpl(address, { headers: { range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(120_000) });
    if (!part.ok && part.status !== 206) throw downloadError(`Кусок клипа не скачался (${part.status})`);
    parts.push(await part.arrayBuffer());
    loaded += parts[parts.length - 1].byteLength;
    onProgress({ stage: 'download', loaded, total: size || loaded });
  }
  return new File(parts, `${safeName(clip.title, 'twitch')}.mp4`, { type: 'video/mp4' });
}

/* ---------- Единая точка: расширение -> сервер -> ошибка (тогда студия предлагает файл) ---------- */

/**
 * @param {string} url ссылка на видео
 * @param {{server?: string, token?: string, onProgress?: Function, hasExtension?: boolean,
 *          viaExtension?: Function, viaServer?: Function, viaTwitch?: Function}} options
 *   hasExtension/viaExtension/viaServer/viaTwitch можно подставить в тестах.
 * @returns {{file: File, via: 'extension'|'server'|'twitch'}}
 */
export async function fetchLink(url, { server, token, onProgress, hasExtension, viaExtension = requestLink, viaServer = requestViaServer, viaTwitch = fetchTwitchClip } = {}) {
  const target = linkHost(url);
  const fail = (reasons) => {
    const error = new Error(reasons.filter(Boolean).join('; ') || 'не получилось скачать видео');
    error.needsFile = true;
    throw error;
  };
  if (!target.site) return fail(['это не ссылка на видео: поддерживаются YouTube, Twitch, TikTok, VK и Instagram']);
  const errors = [];
  // Клипы Twitch идут напрямую: расширение прав на Twitch не имеет, сервер ссылок не нужен.
  if (target.site === 'twitch') {
    try {
      return { file: await viaTwitch(target.url, { onProgress }), via: 'twitch' };
    } catch (error) {
      errors.push(`${error.message}`);
      return fail(errors);
    }
  }
  const withExtension = hasExtension === undefined ? Boolean(extensionVersion()) : hasExtension;
  if (withExtension) {
    try {
      return { file: await viaExtension(target.url, onProgress), via: 'extension' };
    } catch (error) {
      errors.push(`расширение: ${error.message}`);
    }
  }
  if (!SERVER_SITES.has(target.site)) {
    errors.push(`${siteName(target.site)} скачивается только с расширением Klypix`);
    return fail(errors);
  }
  if (!server) return fail([...errors, 'запасной сервер не настроен']);
  try {
    return { file: await viaServer(target.url, server, { token, onProgress }), via: 'server' };
  } catch (error) {
    if (error.code === 'auth') throw error;
    errors.push(`сервер: ${error.message}`);
    return fail(errors);
  }
}
