import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySiteBase, joinBase, siteBase, studioBase } from './site-base.mjs';

// Расширение — только из каталогов. Пустая ссылка: блок этого браузера на /extension/ не показываем.
const AMO_URL = String(process.env.KLYPIX_AMO_URL || '').trim();
const EDGE_URL = String(process.env.KLYPIX_EDGE_URL || '').trim();

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '..');
const out = resolve(webRoot, 'site-dist');

const year = String(new Date().getFullYear());
const base = siteBase();
let html = await readFile(resolve(repoRoot, 'luna/templates/site/landing.html'), 'utf8');
html = html
  .replaceAll('{{page_title}}', 'Klypix — ИИ-нарезка длинных видео в вертикальные клипы')
  .replaceAll('{{meta_description}}', 'ИИ-нарезка длинного видео в вертикальные клипы. В браузере — без сервера: файл не покидает устройство.')
  .replaceAll('{{asset_version}}', 'static')
  .replaceAll('{{year}}', year)
  .replaceAll('{{providers}}', '')
  .replaceAll('{{next}}', 'studio/');

// Гейт «Остался один шаг»: без паролей. Форму входа (Google, Telegram, код на почту) рисует auth.js в #gate-auth.
{
  const start = html.indexOf('<div class="auth">', html.indexOf('id="gate"'));
  const end = html.indexOf('</form>', start);
  if (start < 0 || end < 0) throw new Error('landing gate markup changed: cannot replace the password form');
  html = `${html.slice(0, start)}<div id="gate-auth"></div>${html.slice(end + '</form>'.length)}`;
}
html = html.replaceAll('method="post"', 'method="get"');
html = applySiteBase(html, base);
html = html.replace(
  '<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>',
  `<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>\n          <li><a href="https://github.com/villenxromovv-debug/luna">Исходный код</a></li>\n          <li><a href="${joinBase(base, 'privacy/')}">Конфиденциальность</a></li>\n          <li><a href="${joinBase(base, 'terms/')}">Условия</a></li>`,
);
html = html.replace(
  '</body>',
  `<script src="${joinBase(base, 'site-config.js')}"></script>\n<script type="module" src="${joinBase(base, 'auth.js')}"></script>\n</body>`,
);

if (html.includes('type="password"')) throw new Error('landing still has a password field');
if (html.includes('{{') || html.includes('method="post"') || html.includes('/luna/')) {
  throw new Error('landing still has template markers, a POST form, or a /luna/ prefix');
}

await rm(out, { recursive: true, force: true });
await mkdir(resolve(out, 'studio'), { recursive: true });
await cp(resolve(webRoot, 'dist'), resolve(out, 'studio'), { recursive: true });
const studioIndex = resolve(out, 'studio/index.html');
const studioHtml = (await readFile(studioIndex, 'utf8'))
  .replaceAll(`href="${studioBase()}../`, `href="${base}`)
  .replaceAll('src="/site-config.js"', `src="${joinBase(base, 'site-config.js')}"`);
await writeFile(studioIndex, studioHtml);
await cp(resolve(webRoot, 'src/auth.js'), resolve(out, 'auth.js'));
await cp(resolve(webRoot, 'site-config.js'), resolve(out, 'site-config.js'));
const storeSection = (id, who, title, text, url, label) => `
    <section aria-labelledby="${id}">
      <p class="who">${who}</p>
      <h2 id="${id}">${title}</h2>
      <p>${text}</p>
      <div class="actions">
        <a class="btn-ghost btn" href="${url}" rel="noopener">${label}</a>
      </div>
    </section>`;
const stores = [
  AMO_URL && storeSection('ff', 'Firefox на компьютере', 'Firefox: в один клик', 'Откройте страницу в каталоге Firefox и нажмите «Добавить в Firefox».', AMO_URL, 'Установить из каталога Firefox'),
  EDGE_URL && storeSection('edge', 'Microsoft Edge', 'Edge: в один клик', 'Откройте страницу в каталоге Edge и нажмите «Получить».', EDGE_URL, 'Установить из каталога Edge'),
].filter(Boolean).join('\n');
for (const [file, dir] of [['login.html', 'login'], ['register.html', 'register'], ['extension.html', 'extension'], ['privacy.html', 'privacy'], ['terms.html', 'terms']]) {
  const page = (await readFile(resolve(webRoot, file), 'utf8'))
    .replaceAll('__BASE__', base)
    .replace('<!--STORES-->', stores);
  if (page.includes('type="password"')) throw new Error(`${file} still has a password field`);
  await mkdir(resolve(out, dir), { recursive: true });
  await writeFile(resolve(out, dir, 'index.html'), page);
}
await cp(resolve(repoRoot, 'luna/assets/site'), resolve(out, 'assets/site'), { recursive: true });
// QR-код для входа через бота Telegram (MIT, Kazuhiko Arase)
await mkdir(resolve(out, 'vendor'), { recursive: true });
await cp(resolve(webRoot, 'node_modules/qrcode-generator/qrcode.js'), resolve(out, 'vendor/qrcode.js'));
await cp(resolve(repoRoot, 'luna/assets/fonts'), resolve(out, 'assets/fonts'), { recursive: true });
const cname = (await readFile(resolve(webRoot, 'CNAME'), 'utf8')).trim();
if (cname !== 'klypix.ru') throw new Error(`CNAME must be exactly klypix.ru, got ${cname}`);
await writeFile(resolve(out, 'index.html'), html);
await writeFile(resolve(out, 'CNAME'), `${cname}\n`);
await writeFile(resolve(out, '.nojekyll'), '');
await writeFile(resolve(out, '_headers'), `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless

/studio/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
`);
console.log(`static site written to ${out} (SITE_BASE=${base})`);
