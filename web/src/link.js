// Модуль для студии (web/src/link.js): ссылка -> расширение -> сервер -> файл.
let extVersion = document.documentElement.dataset.klypixExt || null;
window.addEventListener('message', (e) => {
  if (e.source === window && e.data?.source === 'klypix-ext' && e.data.type === 'ready') extVersion = e.data.version;
});

export const extensionVersion = () => extVersion || document.documentElement.dataset.klypixExt || null;
export const pingExtension = () => window.postMessage({ source: 'klypix-page', type: 'ping' }, location.origin);

export function extensionReady(timeout = 800) {
  extVersion = extensionVersion();
  if (extVersion) return Promise.resolve(extVersion);
  pingExtension();
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => (extVersion || Date.now() - t0 > timeout ? resolve(extVersion) : setTimeout(tick, 50));
    tick();
  });
}

export function requestLink(url, onProgress = () => {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const onMsg = (e) => {
      const d = e.data;
      if (!d || d.source !== 'klypix-ext' || d.id !== id) return;
      if (!/^(chrome|moz|safari-web)-extension:\/\//.test(e.origin)) return;
      if (d.type === 'progress') onProgress(d);
      if (d.type === 'error') { window.removeEventListener('message', onMsg); reject(new Error(d.message)); }
      if (d.type === 'done') {
        window.removeEventListener('message', onMsg);
        resolve(new File([d.blob], (d.name || 'video.mp4').replace(/[\\/:*?"<>|]/g, '_'), { type: d.mime || 'video/mp4' }));
      }
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'klypix-page', type: 'fetch', id, url }, location.origin);
  });
}

// Запасной путь без расширения (Safari, телефоны): бесплатный Worker отдаёт куски, склейка тут же в браузере.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function requestViaServer(url, server, onProgress = () => {}) {
  // YouTube отказывает части выходных IP Cloudflare («подтвердите, что вы не бот»): каждый
  // новый запрос уходит с другого IP, поэтому просто пробуем ещё раз.
  let info; let lastError = '';
  for (let attempt = 0; attempt < 12 && !info; attempt++) {
    if (attempt) await sleep(Math.min(300 + 250 * attempt, 2000));
    try {
      const r = await fetch(`${server}/resolve?url=${encodeURIComponent(url)}`);
      const data = await r.json();
      if (r.ok && data.video) info = data;
      else { lastError = data.error || `Сервер ответил ${r.status}`; if (r.status === 400) break; }
    } catch (e) { lastError = e.message; }
  }
  if (!info) throw new Error(lastError || 'Сервер не нашёл видео');
  const total = info.video.size + info.audio.size;
  let loaded = 0;
  const partUrl = (track, s, e) => (info.id && track.itag
    ? `${server}/part?id=${info.id}&itag=${track.itag}&visitor=${encodeURIComponent(info.visitor || '')}&start=${s}&end=${e}`
    : `${server}/chunk?u=${encodeURIComponent(track.url)}&start=${s}&end=${e}`);
  const grab = async (track) => {
    const step = 10 * 1024 * 1024; const ranges = [];
    for (let s = 0; s < track.size; s += step) ranges.push([s, Math.min(s + step, track.size) - 1]);
    const parts = new Array(ranges.length); let next = 0;
    const worker = async () => {
      while (next < ranges.length) {
        const i = next++; const [s, e] = ranges[i];
        let buf = null; let status = 0;
        for (let t = 0; t < 8 && !buf; t++) {
          if (t) await sleep(300 * t);
          try {
            const res = await fetch(partUrl(track, s, e));
            status = res.status;
            const type = res.headers.get('content-type') || '';
            if (res.ok && !type.includes('json')) {
              const b = await res.arrayBuffer();
              if (b.byteLength === e - s + 1) buf = b;
            }
          } catch { status = -1; }
        }
        if (!buf) throw new Error(`Кусок ${i + 1} из ${ranges.length} не скачался (${status})`);
        parts[i] = buf; loaded += buf.byteLength; onProgress({ stage: 'download', loaded, total });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return parts;
  };
  const [vb, ab] = await Promise.all([grab(info.video), grab(info.audio)]);
  onProgress({ stage: 'mux' });
  const { muxAV } = await import('./mux.js');
  const blob = await muxAV(vb, ab);
  return new File([blob], `${info.title}.mp4`.replace(/[\\/:*?"<>|]/g, '_'), { type: 'video/mp4' });
}

// Единая точка: расширение -> сервер -> ошибка (тогда студия просит файл).
export async function fetchLink(url, { server, onProgress } = {}) {
  const errors = [];
  if (extensionVersion() || await extensionReady(300)) {
    try { return { file: await requestLink(url, onProgress), via: 'extension' }; } catch (e) { errors.push(`расширение: ${e.message}`); }
  }
  if (server) {
    try { return { file: await requestViaServer(url, server, onProgress), via: 'server' }; } catch (e) { errors.push(`сервер: ${e.message}`); }
  }
  const err = new Error(errors.join('; ') || 'нет расширения и запасного сервера');
  err.needsFile = true; throw err;
}
