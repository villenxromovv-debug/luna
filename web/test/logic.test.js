import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cleanCaption, dropOverlaps, getHighlights, parseClips, PROMPT } from '../src/highlights.js';
import { chunkText, screenAt, buildScreens } from '../src/subtitles.js';
import { formatTimecode, parseTimecode } from '../src/time.js';
import { applySiteBase, siteBase, studioBase } from '../scripts/site-base.mjs';
import {
  authToken, login, logout, me, ownerKey, providerLabel, register, saveApiSession, session, studioPath, usesAuthApi, usesSupabase,
} from '../src/auth.js';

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

test('worker account: session without email, token for our workers, owner key, dead session', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const originalFetch = globalThis.fetch;
  try {
    globalThis.KLYPIX_SITE_CONFIG = { AUTH_API: 'https://auth.example.test/', STUDIO_URL: '' };
    assert.equal(usesAuthApi(), true);
    assert.equal(studioPath(), '/studio/');
    // Вход через Telegram: почты нет, сессия всё равно живая.
    saveApiSession({ user: { id: 'u1', email: '', name: 'Анна', provider: 'telegram' }, token: 'jwt-1', expiresAt: Date.now() + 60_000 });
    assert.equal(session().id, 'u1');
    assert.equal(authToken(), 'jwt-1');
    assert.equal(ownerKey(), 'user:u1');
    assert.equal(providerLabel(), 'Telegram');
    // Сервер не ответил: сессию не трогаем.
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    assert.equal(await me(), null);
    assert.equal(authToken(), 'jwt-1');
    // Сервер отверг токен: сессия стёрта.
    globalThis.fetch = async (url, init) => {
      assert.equal(url, 'https://auth.example.test/me');
      assert.equal(init.headers.Authorization, 'Bearer jwt-1');
      return new Response('{}', { status: 401 });
    };
    assert.equal(await me(), false);
    assert.equal(session(), null);
    assert.equal(authToken(), '');
    assert.equal(ownerKey(), 'anonymous');
    // Парольный режим (AUTH_API пуст) и подшивка STUDIO_URL.
    globalThis.KLYPIX_SITE_CONFIG = { AUTH_API: '', STUDIO_URL: '/app' };
    assert.equal(usesAuthApi(), false);
    assert.equal(studioPath(), '/app/');
    globalThis.KLYPIX_SITE_CONFIG = { AUTH_API: '', STUDIO_URL: '' };
    await register({ email: 'B@b.co', password: 'longpassword', passwordConfirm: 'longpassword' });
    assert.equal(ownerKey(), 'email:b@b.co');
    assert.equal(authToken(), '');
    assert.equal(providerLabel(), 'в этом браузере');
    logout();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.KLYPIX_SITE_CONFIG = { SUPABASE_URL: '', SUPABASE_ANON_KEY: '' };
  }
});

test('login and register pages serve both sign-in modes', () => {
  for (const page of ['login.html', 'register.html']) {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
    assert.match(html, /id="auth-root"/, page);
    assert.equal((html.match(/data-api-only/g) || []).length >= 2, true, page);
    assert.equal((html.match(/data-password-only/g) || []).length >= 2, true, page);
  }
});
