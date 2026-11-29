// Мост между страницей Клипикс и расширением. Работает только на доменах из manifest.json.
(() => {
  const VERSION = chrome.runtime.getManifest().version;
  document.documentElement.dataset.klypixExt = VERSION;
  const announce = () => window.postMessage({ source: 'klypix-ext', type: 'ready', version: VERSION }, location.origin);
  announce();
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== 'klypix-page') return;
    if (msg.type === 'ping') announce();
    if (msg.type === 'fetch' && typeof msg.url === 'string' && typeof msg.id === 'string') {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.style.display = 'none';
      const q = new URLSearchParams({ id: msg.id, url: msg.url, origin: location.origin });
      frame.src = chrome.runtime.getURL('bridge.html') + '#' + q.toString();
      const done = (e) => {
        if (e.source === frame.contentWindow && e.data?.source === 'klypix-ext' && e.data.id === msg.id && (e.data.type === 'done' || e.data.type === 'error')) {
          window.removeEventListener('message', done);
          setTimeout(() => frame.remove(), 1000);
        }
      };
      window.addEventListener('message', done);
      (document.body || document.documentElement).append(frame);
    }
  });
})();
