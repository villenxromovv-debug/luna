import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchLink, fetchTwitchClip, linkHost, rangesFor, requestViaServer, safeName } from '../src/link.js';
import { fetchYouTubePreview, youtubeId } from '../src/oembed.js';

const YOUTUBE = 'https://youtu.be/BaW_jenozKc';

test('links are recognised by site', () => {
  assert.deepEqual(linkHost('https://youtu.be/BaW_jenozKc?t=1'), { site: 'youtube', url: 'https://youtu.be/BaW_jenozKc?t=1' });
  assert.equal(linkHost('https://www.youtube.com/watch?v=BaW_jenozKc').site, 'youtube');
  assert.equal(linkHost('https://youtube.com/shorts/BaW_jenozKc').site, 'youtube');
  assert.equal(linkHost('https://m.youtube.com/live/BaW_jenozKc').site, 'youtube');
  assert.equal(linkHost('https://www.tiktok.com/@scout2015/video/6718335390845095173').site, 'tiktok');
  assert.equal(linkHost('https://clips.twitch.tv/FaintLightGullWholeWheat').site, 'twitch');
  assert.equal(linkHost('https://www.twitch.tv/rossbroadcast/clip/ConfidentBravehumanChefFrank').site, 'twitch');
  assert.equal(linkHost('https://clips.twitch.tv/embed?clip=InquisitiveBreakableYogurtJebaited').site, 'twitch');
  assert.equal(linkHost('https://www.twitch.tv/rossbroadcast').site, null);
  assert.equal(linkHost('https://www.twitch.tv/videos/123456').site, null);
  assert.equal(linkHost('https://vk.com/video-123456_789012').site, 'vk');
  assert.equal(linkHost('https://www.instagram.com/reel/abc/').site, 'instagram');
  assert.equal(linkHost('https://example.com/watch?v=1').site, null);
  assert.equal(linkHost('javascript:alert(1)').site, null);
  assert.equal(linkHost('просто текст').site, null);
  assert.equal(linkHost('').site, null);
});

test('ranges split a track into server-sized chunks', () => {
  assert.deepEqual(rangesFor(25 * 1024 * 1024, 10 * 1024 * 1024), [[0, 10485759], [10485760, 20971519], [20971520, 26214399]]);
  assert.deepEqual(rangesFor(1, 10), [[0, 0]]);
});

test('file names lose characters a filesystem rejects', () => {
  assert.equal(safeName('a/b:c*d?"<>|'), 'a_b_c_d_____');
  assert.equal(safeName('   '), 'video');
});

test('with the extension the video comes from the device and the server is never asked', async () => {
  const calls = [];
  const file = { name: 'a.mp4' };
  const result = await fetchLink(YOUTUBE, {
    server: 'https://link.example',
    token: 't',
    hasExtension: true,
    viaExtension: async (url) => { calls.push(['extension', url]); return file; },
    viaServer: async () => { calls.push(['server']); throw new Error('must not be called'); },
  });
  assert.equal(result.via, 'extension');
  assert.equal(result.file, file);
  assert.deepEqual(calls, [['extension', YOUTUBE]]);
});

test('without the extension a YouTube link goes through the server with the session token', async () => {
  const seen = [];
  const file = { name: 'b.mp4' };
  const result = await fetchLink('https://www.youtube.com/watch?v=BaW_jenozKc', {
    server: 'https://link.example',
    token: 'jwt',
    hasExtension: false,
    viaExtension: async () => { throw new Error('must not be called'); },
    viaServer: async (url, server, options) => { seen.push([url, server, options.token]); return file; },
  });
  assert.equal(result.via, 'server');
  assert.deepEqual(seen, [['https://www.youtube.com/watch?v=BaW_jenozKc', 'https://link.example', 'jwt']]);
});

test('an expired session is reported as is, not as "download the file"', async () => {
  await assert.rejects(
    () => fetchLink(YOUTUBE, {
      server: 'https://link.example',
      token: 'jwt',
      hasExtension: false,
      viaServer: async () => { const error = new Error('Сессия закончилась'); error.code = 'auth'; throw error; },
    }),
    (error) => error.code === 'auth' && error.needsFile === undefined,
  );
  // The real server function, without a token: no request is sent at all.
  await assert.rejects(
    () => fetchLink(YOUTUBE, { server: 'https://link.example', token: '', hasExtension: false }),
    (error) => error.code === 'auth',
  );
});

test('TikTok and VK need the extension; a broken link fails at once', async () => {
  const never = async () => { throw new Error('must not be called'); };
  await assert.rejects(
    () => fetchLink('https://www.tiktok.com/@a/video/1', { server: 'https://link.example', token: 'jwt', hasExtension: false, viaServer: never }),
    (error) => error.needsFile === true && /TikTok скачивается только с расширением/.test(error.message),
  );
  await assert.rejects(
    () => fetchLink('https://example.com/not-a-video', { server: 'https://link.example', token: 'jwt' }),
    (error) => error.needsFile === true && /не ссылка на видео/.test(error.message),
  );
});

test('a final refusal from the server is shown at once; only a bot check is retried', async () => {
  const refused = (status, error, retry) => ({ ok: false, status, json: async () => ({ error, retry }) });
  const resolved = { ok: true, status: 200, json: async () => ({ id: 'jNQXAC9IVRw', title: 'Zoo', video: { itag: 137, size: 10 }, audio: { itag: 140, size: 10 } }) };
  const dead = { ok: false, status: 401, json: async () => ({}) };
  // Скачивание после удачного разбора обрываем чужой сессией: дальше проверять нечего.
  const attempts = async (replies) => {
    let calls = 0;
    try {
      await requestViaServer('https://www.youtube.com/watch?v=jNQXAC9IVRw', 'https://link.example', {
        token: 'jwt',
        fetchImpl: async () => replies[Math.min(calls++, replies.length - 1)],
      });
    } catch (error) {
      return { calls, error };
    }
    return { calls, error: null };
  };
  const closed = await attempts([refused(502, 'Видео недоступно', false)]);
  assert.equal(closed.calls, 1);
  assert.equal(closed.error.message, 'Видео недоступно');
  const bot = await attempts([refused(503, 'подтвердите, что вы не бот', true), refused(503, 'подтвердите, что вы не бот', true), resolved, dead]);
  // Два отказа, удачный разбор и по одному куску на дорожку (две дорожки), остановленных чужой сессией.
  assert.equal(bot.calls, 5);
  assert.equal(bot.error.code, 'auth');
});

test('a Twitch clip is downloaded by the browser itself, straight from Twitch', async () => {
  const seen = [];
  const clip = {
    data: {
      clip: {
        title: 'Grand Final',
        playbackAccessToken: { signature: 'sig', value: 'tok' },
        assets: [{ videoQualities: [{ quality: '1080', sourceURL: 'https://d1ndex63qxojbr.cloudfront.net/land.mp4' }] }],
      },
    },
  };
  const fetchImpl = async (url, init = {}) => {
    seen.push([String(url), init]);
    if (String(url) === 'https://gql.twitch.tv/gql') return new Response(JSON.stringify([clip]), { headers: { 'content-type': 'application/json' } });
    if (init.headers.range === 'bytes=0-0') return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/1000' } });
    return new Response(new Uint8Array(1000), { status: 206, headers: { 'content-type': 'binary/octet-stream' } });
  };
  const file = await fetchTwitchClip('https://clips.twitch.tv/FaintLightGullWholeWheat', { fetchImpl });
  assert.equal(file.name, 'Grand Final.mp4');
  assert.equal(file.size, 1000);
  // API зовётся с ключом сайта Twitch, байты — с подписью клипа.
  assert.equal(seen[0][1].headers['client-id'], 'ue6666qo983tsx6so1t0vnawi233wa');
  assert.equal(new URL(seen[1][0]).searchParams.get('sig'), 'sig');
  assert.equal(new URL(seen[1][0]).searchParams.get('token'), 'tok');
});

test('a Twitch link never calls the extension or our server', async () => {
  const calls = [];
  const file = { name: 'clip.mp4' };
  const result = await fetchLink('https://clips.twitch.tv/FaintLightGullWholeWheat', {
    hasExtension: true,
    viaExtension: async () => { calls.push('extension'); throw new Error('не должен зваться'); },
    viaServer: async () => { calls.push('server'); throw new Error('не должен зваться'); },
    viaTwitch: async (url) => { calls.push(['twitch', url]); return file; },
  });
  assert.equal(result.via, 'twitch');
  assert.equal(result.file, file);
  assert.deepEqual(calls, [['twitch', 'https://clips.twitch.tv/FaintLightGullWholeWheat']]);
  // Ссылка не на клип (канал, запись) честно говорит «не клип» и предлагает файл.
  await assert.rejects(
    () => fetchLink('https://www.twitch.tv/videos/123456', { hasExtension: true, viaExtension: async () => { throw new Error('не должен зваться'); } }),
    (error) => error.needsFile === true && /поддерживаются YouTube, Twitch/.test(error.message),
  );
});

test('the preview takes the title from our link server; the thumbnail is always there', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/preview?')) {
      assert.equal(init.headers.Authorization, 'Bearer jwt');
      const ok = !String(url).includes('aaaaaaaaaaa');
      return { ok, status: ok ? 200 : 404, json: async () => (ok ? { title: 'Моё видео', thumbnail: 'https://i.ytimg.com/vi/jQeYcWMDm0Q/hqdefault.jpg' } : { error: 'нет такого видео' }) };
    }
    throw new Error('лишний запрос: ' + String(url).slice(0, 60));
  };
  try {
    const found = await fetchYouTubePreview('https://www.youtube.com/watch?v=jQeYcWMDm0Q', { server: 'https://link.example', token: 'jwt' });
    assert.equal(found.title, 'Моё видео');
    assert.equal(found.thumbnail, 'https://i.ytimg.com/vi/jQeYcWMDm0Q/hqdefault.jpg');
    // Без сервера и токена обложка всё равно есть: она не требует ни API, ни входа.
    const bare = await fetchYouTubePreview('https://youtu.be/jNQXAC9IVRw', {});
    assert.match(bare.thumbnail, /i\.ytimg\.com\/vi\/jNQXAC9IVRw\//);
    assert.equal(bare.title, '');
    const other = await fetchYouTubePreview('https://www.tiktok.com/@a/video/1', {});
    assert.equal(other.error, 'not a youtube link');
    const dead = await fetchYouTubePreview('https://www.youtube.com/watch?v=aaaaaaaaaaa', { server: 'https://link.example', token: 'jwt' });
    assert.ok(dead.error);
  } finally {
    globalThis.fetch = saved;
  }
});

test('when both ways fail the error lists both and offers the file', async () => {
  await assert.rejects(
    () => fetchLink(YOUTUBE, {
      server: 'https://link.example',
      token: 'jwt',
      hasExtension: true,
      viaExtension: async () => { throw new Error('нет дорожек'); },
      viaServer: async () => { throw new Error('Сервер ответил 502'); },
    }),
    (error) => error.needsFile === true
      && /расширение: нет дорожек/.test(error.message)
      && /сервер: Сервер ответил 502/.test(error.message),
  );
});
