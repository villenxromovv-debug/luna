import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCaption, dropOverlaps, getHighlights, parseClips, PROMPT } from '../src/highlights.js';
import { chunkText, screenAt, buildScreens } from '../src/subtitles.js';
import { formatTimecode, parseTimecode } from '../src/time.js';
import { applySiteBase, siteBase, studioBase } from '../scripts/site-base.mjs';

test('site base defaults to the apex and can mount under /luna/', () => {
  assert.equal(siteBase({}), '/');
  assert.equal(studioBase({}), '/studio/');
  assert.equal(siteBase({ SITE_BASE: '/luna' }), '/luna/');
  assert.equal(studioBase({ SITE_BASE: '/luna/' }), '/luna/studio/');
  const rooted = applySiteBase('<a href="/"></a><a href="/login">Войти</a><img src="/assets/site/a.svg"><a href="#result">Что получится</a>', '/');
  assert.match(rooted, /href="\/studio\/"/);
  assert.match(rooted, /src="\/assets\/site\/a.svg"/);
  assert.equal(rooted.includes('/luna/'), false);
  const nested = applySiteBase('<a href="/"></a><img src="/assets/site/a.svg">', '/luna/');
  assert.match(nested, /href="\/luna\/"/);
  assert.match(nested, /src="\/luna\/assets\/site\/a.svg"/);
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
