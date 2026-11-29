// Онбординг студии: обязательный шаг «Подключите Klypix к браузеру» и короткое обучение с подсказками на живом интерфейсе.

export const TUTORIAL_KEY = 'klypix.tutorial.v1';
export const OFFER_KEY = 'klypix.ext-offer.v1'; // localStorage: «Пропустить» на карточке расширения
export const EXT_SEEN_KEY = 'klypix.ext-seen.v1'; // localStorage: расширение заметила любая вкладка
export const EXAMPLE_LINK = 'https://www.youtube.com/watch?v=iG9CE55wbtY';

// Ссылки по умолчанию идут через сервер. Расширение предлагаем только там, где оно ставится из каталога в один клик.
export function browserKind(ua = '', touchPoints = 0) {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1);
  if (ios || /Android/i.test(ua)) return 'mobile';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Chrome\/|Chromium\/|YaBrowser\/|OPR\//.test(ua)) return 'chromium';
  if (/Safari\//.test(ua)) return 'safari';
  return 'other';
}

// Ссылка на каталог для этого браузера или '' (тогда карточки нет: сразу обучение).
export function storeUrl(kind, config = {}) {
  if (kind === 'firefox') return String(config.AMO_URL || '').trim();
  if (kind === 'edge') return String(config.EDGE_URL || '').trim();
  return '';
}

const STORE_COPY = {
  firefox: 'Нажмите «Добавить в Firefox» и вернитесь на эту вкладку.',
  edge: 'Нажмите «Получить» и вернитесь на эту вкладку.',
};

const store = (s, k, v) => { try { if (v === undefined) return s.getItem(k); s.setItem(k, v); } catch { return null; } return v; };

export const offerDismissed = () => store(localStorage, OFFER_KEY) === 'skip';
export const markExtensionSeen = (ver) => { if (ver && store(localStorage, EXT_SEEN_KEY) !== ver) store(localStorage, EXT_SEEN_KEY, ver); };

/**
 * Лёгкая необязательная карточка «Установить расширение (1 клик)». Не блокирует студию.
 * Promise: 'installed' | 'skipped'. ping() — спросить расширение, version() — что уже известно.
 */
export function runExtensionOffer({ kind, url, ping, version }) {
  const card = document.getElementById('offer');
  const install = card.querySelector('#offer-install');
  const wait = card.querySelector('#offer-wait');
  install.href = url;
  card.querySelector('#offer-hint').textContent = STORE_COPY[kind] || '';
  card.dataset.state = '';
  wait.hidden = true;
  card.hidden = false;

  return new Promise((resolve) => {
    let finished = false;
    const stop = () => {
      finished = true;
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('storage', onStorage);
    };
    const done = (how) => {
      if (finished) return;
      stop();
      if (how === 'installed') {
        card.dataset.state = 'done';
        wait.hidden = false;
        wait.textContent = '✓ Расширение подключено';
        setTimeout(() => { card.hidden = true; resolve(how); }, 900);
      } else { card.hidden = true; resolve(how); }
    };
    const check = () => {
      if (version()) return done('installed');
      ping();
      setTimeout(() => version() && done('installed'), 150);
    };
    // Расширение открывает свою вкладку студии; если в этой вкладке его мост не появился — перезагружаемся.
    const onStorage = (e) => {
      if (e.key !== EXT_SEEN_KEY || !e.newValue || version() || finished) return;
      stop();
      card.dataset.state = 'done';
      wait.hidden = false;
      wait.textContent = '✓ Расширение подключено. Обновляю студию…';
      setTimeout(() => location.reload(), 900);
    };
    install.onclick = () => {
      wait.hidden = false;
      wait.textContent = 'Ждём расширение…';
    };
    card.querySelector('#offer-skip').onclick = () => {
      store(localStorage, OFFER_KEY, 'skip');
      done('skipped');
    };
    const timer = setInterval(check, 1500);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('storage', onStorage);
    check();
  });
}

/* ——— обучение: три подсказки на настоящем интерфейсе ——— */

const STEPS = [
  { target: () => document.querySelector('.linkrow'), title: 'Вставьте ссылку', text: 'YouTube, TikTok или VK. Пример уже в поле, нажмите «Открыть».', next: null },
  { anchor: () => document.querySelector('.actions'), target: () => (document.querySelector('#highlights li') ? document.getElementById('highlights') : document.getElementById('find')), title: 'Выберите клип', text: '«Найти клипы» отметит сильные моменты, нажмите на любой. Или задайте начало и конец сами.', next: 'Дальше' },
  { anchor: () => document.querySelector('.actions'), target: () => document.getElementById('export'), title: 'Скачайте', text: '«Скачать MP4» соберёт вертикальный ролик с субтитрами прямо в браузере.', next: 'Готово' },
];

export function createTutorial({ editorReady }) {
  const card = document.getElementById('coach');
  let step = -1;
  let target = null;
  const done = () => store(localStorage, TUTORIAL_KEY) === 'done';

  const place = () => {
    if (card.hidden || !target) return;
    const r = target.getBoundingClientRect();
    const a = (STEPS[step]?.anchor?.() || target).getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 32);
    card.style.width = `${w}px`;
    const h = card.offsetHeight;
    let left; let top;
    if (a.left - w - 24 >= 16) {
      // есть место слева (кнопки в правой колонке): не закрываем соседние кнопки
      left = a.left - w - 24;
      top = Math.max(16, Math.min(r.top, window.innerHeight - h - 16));
    } else {
      left = Math.max(16, Math.min(r.left, window.innerWidth - w - 16));
      const below = r.bottom + 12;
      top = below + h > window.innerHeight - 16 && r.top - h - 12 > 16 ? r.top - h - 12 : below;
    }
    card.style.left = `${left + window.scrollX}px`;
    card.style.top = `${top + window.scrollY}px`;
  };
  const clearTarget = () => { target?.classList.remove('coach-target'); target = null; };
  const hide = () => { card.hidden = true; clearTarget(); };
  const finish = () => { store(localStorage, TUTORIAL_KEY, 'done'); step = 3; hide(); };
  const show = (i) => {
    step = i;
    const s = STEPS[i];
    clearTarget();
    target = s.target();
    if (!target || target.closest('[hidden]')) { card.hidden = true; return; }
    target.classList.add('coach-target');
    card.querySelector('.coach__count').textContent = `${i + 1} / ${STEPS.length}`;
    card.querySelector('.coach__title').textContent = s.title;
    card.querySelector('.coach__text').textContent = s.text;
    const next = card.querySelector('.coach__next');
    next.hidden = !s.next;
    next.textContent = s.next || '';
    card.hidden = false;
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    place();
  };
  card.querySelector('.coach__next').onclick = () => (step >= STEPS.length - 1 ? finish() : show(step + 1));
  card.querySelector('.coach__skip').onclick = finish;
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, { passive: true });

  return {
    get active() { return step >= 0 && step < STEPS.length && !done(); },
    start() {
      if (done()) return false;
      if (editorReady()) show(1); else show(0);
      return true;
    },
    // ссылка начала скачиваться: прячем первую подсказку
    linkStarted() { if (this.active && step === 0) hide(); },
    // при ошибке подсказку не возвращаем: она закрыла бы текст ошибки; продолжим, когда видео откроется
    linkFailed() {},
    pause() { if (step >= 0 && step < STEPS.length) hide(); },
    resume() {
      if (done() || step < 0 || step >= STEPS.length) return;
      show(step <= 0 && editorReady() ? 1 : Math.max(step, 0));
    },
    editorShown() { if (this.active && step <= 0) requestAnimationFrame(() => show(1)); },
    finish,
  };
}
