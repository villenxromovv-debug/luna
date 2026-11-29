import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCaption, dropOverlaps, getHighlights, parseClips, PROMPT } from '../src/highlights.js';
import { chunkText, screenAt, buildScreens } from '../src/subtitles.js';
import { formatTimecode, parseTimecode } from '../src/time.js';
import { applySiteBase, siteBase, studioBase } from '../scripts/site-base.mjs';
import { login, logout, register, session, usesSupabase } from '../src/auth.js';

test('site base defaults to the apex and can mount under /luna/', () => {
  assert.equal(siteBase({}), '/');
  assert.equal(studioBase({}), '/studio/');
  assert.equal(siteBase({ SITE_BASE: '/luna' }), '/luna/');
  assert.equal(studioBase({ SITE_BASE: '/luna/' }), '/luna/studio/');
  const rooted = applySiteBase('<a href="/"></a><a href="/login">Войти</a><a href="/register">Регистрация</a><img src="/assets/site/a.svg"><a href="#result">Что получится</a>', '/');
  assert.match(rooted, /href="\/login\/"/);
  assert.match(rooted, /href="\/register\/"/);
  assert.match(rooted, /href="\/studio\/"/);
  assert.match(rooted, /src="\/assets\/site\/a.svg"/);
  assert.equal(rooted.includes('/luna/'), false);
  const footer = applySiteBase('<ul><li><a href="#result">Что получится</a></li></ul>', '/');
  assert.match(footer, /<li><a href="\/studio\/">Студия<\/a><\/li>/);
  assert.match(footer, /<li><a href="\/extension\/">Расширение<\/a><\/li>/);
  assert.equal(/<\/a>\s*<a/.test(footer), false, 'ссылки в подвале не должны склеиваться в одном <li>');
  const nested = applySiteBase('<a href="/"></a><img src="/assets/site/a.svg">', '/luna/');
  assert.match(nested, /href="\/luna\/"/);
  assert.match(nested, /src="\/luna\/assets\/site\/a.svg"/);
});

test('local account stores a hash and rejects a mismatched confirmation', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  globalThis.KLYPIX_SITE_CONFIG = { SUPABASE_URL: '', SUPABASE_ANON_KEY: '' };
  assert.equal(usesSupabase(), false);
  await assert.rejects(() => register({ email: 'a@b.co', password: 'short', passwordConfirm: 'short' }));
  await assert.rejects(() => register({ email: 'a@b.co', password: 'longpassword', passwordConfirm: 'other-pass1' }));
  await register({ email: 'A@B.co', password: 'longpassword', passwordConfirm: 'longpassword' });
  assert.equal(session().email, 'a@b.co');
  assert.equal(store.get('klypix.accounts.v1').includes('longpassword'), false);
  logout();
  assert.equal(session(), null);
  await login({ email: 'a@b.co', password: 'longpassword' });
  assert.equal(session().email, 'a@b.co');
  await assert.rejects(() => login({ email: 'a@b.co', password: 'longpasswordX' }));
});

test('timecodes round-trip minutes and hours', () => {
  assert.equal(parseTimecode('1:02.50'), 62.5);
  assert.equal(parseTimecode('1:00:02'), 3602);
  assert.equal(formatTimecode(62.5), '1:02.50');
  assert.equal(parseTimecode('nope'), null);
});

test('caption chunks avoid a one-word screen', () => {
  assert.deepEqual(chunkText('one two three four five'), [
    ['one', 'two', 'three'],
    ['four', 'five'],
  ]);
});

test('screens follow the spoken words', () => {
  const screens = buildScreens([
    {
      start: 1,
      end: 3,
      text: 'one two three four',
      words: [
        { start: 1, end: 1.4, text: 'one' },
        { start: 1.4, end: 1.8, text: 'two' },
        { start: 1.8, end: 2.3, text: 'three' },
        { start: 2.3, end: 3, text: 'four' },
      ],
    },
  ], 'karaoke');
  assert.ok(screens.length >= 1);
  assert.equal(screenAt(screens, 1.1).text.includes('one'), true);
  assert.equal(screens.some((screen) => screen.words.some((word) => word.text === 'four')), true);
});

test('prompt still asks for hooks and JSON segment numbers', () => {
  assert.match(PROMPT, /opens on a hook/);
  assert.match(PROMPT, /\{"clips"/);
  assert.match(PROMPT, /привет, меня зовут/);
});

test('cleaner strips emoji and hashtags', () => {
  assert.equal(cleanCaption('Привет ⭐ #tag — вот'), 'Привет, вот');
});

test('higher score wins an overlap', () => {
  const kept = dropOverlaps([
    { start_time: 0, end_time: 20, score: 40, title: 'weak' },
    { start_time: 2, end_time: 22, score: 90, title: 'strong' },
  ]);
  assert.deepEqual(kept.map((item) => item.title), ['strong']);
});

test('model JSON becomes a clip on segment boundaries', async () => {
  const segments = Array.from({ length: 8 }, (_, index) => ({
    start: index * 5,
    end: (index + 1) * 5,
    text: `Sentence number ${index} ends here.`,
  }));
  const result = await getHighlights({ segments, duration: 40 }, {
    numClips: 1,
    clipLanguage: 'ru',
    rerank: false,
    llm: async () => '```json\n{"clips":[{"first":0,"last":3,"score":88,"title":"Хук ⭐ #tag","caption":"Одна мысль."}]}\n```',
  });
  assert.equal(result.highlights.length, 1);
  assert.equal(result.highlights[0].start_time, 0);
  assert.equal(result.highlights[0].end_time, 20);
  assert.equal(result.highlights[0].score, 88);
  assert.equal(result.highlights[0].title.includes('#'), false);
  assert.equal(parseClips('{"clips":[{"first":1,"last":2}]}')[0].first, 1);
});

test('onboarding: extension only from a store, everyone else goes straight to the tutorial', async () => {
  const { browserKind, storeUrl } = await import('../src/onboarding.js');
  const ua = {
    chrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    yandex: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 YaBrowser/24.12.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
    firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
    safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
    androidChrome: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
    androidFirefox: 'Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0',
  };
  assert.equal(browserKind(ua.chrome), 'chromium');
  assert.equal(browserKind(ua.yandex), 'chromium');
  assert.equal(browserKind(ua.edge), 'edge');
  assert.equal(browserKind(ua.firefox), 'firefox');
  assert.equal(browserKind(ua.safari), 'safari');
  assert.equal(browserKind(ua.safari, 5), 'mobile', 'iPad притворяется Mac');
  assert.equal(browserKind(ua.iphone), 'mobile');
  assert.equal(browserKind(ua.androidChrome), 'mobile');
  assert.equal(browserKind(ua.androidFirefox), 'mobile');
  const cfg = { AMO_URL: 'https://addons.mozilla.org/firefox/addon/klypix/', EDGE_URL: '' };
  assert.equal(storeUrl('firefox', cfg), cfg.AMO_URL);
  assert.equal(storeUrl('edge', cfg), '', 'Edge без ссылки на каталог — без карточки');
  assert.equal(storeUrl('edge', { EDGE_URL: 'https://microsoftedge.microsoft.com/addons/detail/x' }), 'https://microsoftedge.microsoft.com/addons/detail/x');
  for (const kind of ['chromium', 'safari', 'mobile', 'other']) assert.equal(storeUrl(kind, cfg), '', kind);
});
