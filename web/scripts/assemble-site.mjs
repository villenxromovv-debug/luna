import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '..');
const out = resolve(webRoot, 'site-dist');

const year = String(new Date().getFullYear());
let html = await readFile(resolve(repoRoot, 'luna/templates/site/landing.html'), 'utf8');
html = html
  .replaceAll('{{page_title}}', 'Klypix — ИИ-нарезка длинных видео в вертикальные клипы')
  .replaceAll('{{meta_description}}', 'ИИ-нарезка длинного видео в вертикальные клипы. В браузере — без сервера: файл не покидает устройство.')
  .replaceAll('{{asset_version}}', 'static')
  .replaceAll('{{year}}', year)
  .replaceAll('{{providers}}', '')
  .replaceAll('{{next}}', 'studio/');

html = html.replaceAll('href="/login"', 'href="studio/"');
html = html.replaceAll('href="/register"', 'href="studio/"');
html = html.replaceAll('action="/register"', 'action="studio/"');
html = html.replaceAll('method="post"', 'method="get"');
html = html.replaceAll('src="/assets/', 'src="assets/');
html = html.replaceAll('href="/assets/', 'href="assets/');
html = html.replaceAll('href="/"', 'href="./"');
html = html.replaceAll(
  '<a href="#result">Что получится</a>',
  '<a href="studio/">Студия</a>\n          <a href="#result">Что получится</a>',
);
html = html.replace(
  '<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>',
  '<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>\n          <li><a href="https://github.com/villenxromovv-debug/luna">Исходный код</a></li>',
);
html = html.replace(
  '<h2 class="gate__title" id="gate-title" tabindex="-1">Остался один шаг — аккаунт</h2>\n        <p class="gate__note">Клипы сохранятся в медиатеке аккаунта. Ссылка подставится в студию сразу после входа.</p>',
  '<h2 class="gate__title" id="gate-title" tabindex="-1">Ссылку скачать нельзя — откройте студию</h2>\n        <p class="gate__note">На этой странице нет сервера для YouTube, Twitch, Reels и TikTok. Загрузите файл в браузерной студии: видео никуда не отправляется.</p>',
);
html = html.replace('Клипы ждут в вашем аккаунте', 'Студия открывается в браузере');
html = html.replace(
  'Войдите один раз: задачи, настройки и готовые файлы сохранятся в медиатеке.',
  'Аккаунт не нужен: загрузите файл, нарезка и субтитры считаются на вашем устройстве.',
);
html = html.replace(
  '<p>Почтой с паролем, через Google или Telegram — если они включены на сервере. Первый зарегистрированный аккаунт получает права администратора.</p>',
  '<p>На опубликованной странице кнопка «Войти» открывает студию в браузере, без аккаунта. Почта, Google и Telegram остаются в серверной сборке Klypix.</p>',
);
html = html.replace(
  '<p>В медиатеке аккаунта. Их можно скачать сразу или вернуться к ним позже.</p>',
  '<p>В браузерной студии проект лежит в этом браузере, а готовый ролик скачивается файлом. На сервер видео не отправляется.</p>',
);
html = html.replaceAll(
  'Вход через Google заработает после подключения OAuth-ключей на сервере — пока заходи почтой.',
  'Вход через Google есть только в серверной версии. Здесь откройте студию в браузере.',
);
html = html.replaceAll(
  'Вход через Telegram заработает после подключения бота на сервере — пока заходи почтой.',
  'Вход через Telegram есть только в серверной версии. Здесь откройте студию в браузере.',
);

if (html.includes('{{') || html.includes('href="/login"') || html.includes('src="/assets/')) {
  throw new Error('landing still has template markers or absolute asset paths');
}

await rm(out, { recursive: true, force: true });
await mkdir(resolve(out, 'studio'), { recursive: true });
await cp(resolve(webRoot, 'dist'), resolve(out, 'studio'), { recursive: true });
await cp(resolve(repoRoot, 'luna/assets/site'), resolve(out, 'assets/site'), { recursive: true });
await cp(resolve(repoRoot, 'luna/assets/fonts'), resolve(out, 'assets/fonts'), { recursive: true });
await writeFile(resolve(out, 'index.html'), html);
await writeFile(resolve(out, '.nojekyll'), '');
await writeFile(resolve(out, '_headers'), `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless

/studio/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
`);
console.log(`static site written to ${out}`);
