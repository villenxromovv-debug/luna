import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySiteBase, joinBase, siteBase, studioBase } from './site-base.mjs';
import { isDir, zipDir } from './zip-dir.mjs';

// Ссылка на расширение в каталоге Firefox. Пусто, пока Mozilla его не опубликовала.
const AMO_URL = String(process.env.KLYPIX_AMO_URL || '').trim();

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

html = html.replaceAll('method="post"', 'method="get"');
html = applySiteBase(html, base);
html = html.replace(
  '<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>',
  '<li><a href="https://www.gnu.org/licenses/agpl-3.0.html">Лицензия AGPL-3.0</a></li>\n          <li><a href="https://github.com/villenxromovv-debug/luna">Исходный код</a></li>',
);
html = html.replace(
  '</body>',
  `<script src="${joinBase(base, 'site-config.js')}"></script>\n<script type="module" src="${joinBase(base, 'auth.js')}"></script>\n</body>`,
);

if (html.includes('{{') || html.includes('method="post"') || html.includes('/luna/')) {
  throw new Error('landing still has template markers, a POST form, or a /luna/ prefix');
}

await rm(out, { recursive: true, force: true });
await mkdir(resolve(out, 'studio'), { recursive: true });
await cp(resolve(webRoot, 'dist'), resolve(out, 'studio'), { recursive: true });
const studioIndex = resolve(out, 'studio/index.html');
const studioHtml = (await readFile(studioIndex, 'utf8'))
  .replaceAll(`href="${studioBase()}../"`, `href="${base}"`)
  .replaceAll('src="/site-config.js"', `src="${joinBase(base, 'site-config.js')}"`);
await writeFile(studioIndex, studioHtml);
await cp(resolve(webRoot, 'src/auth.js'), resolve(out, 'auth.js'));
await cp(resolve(webRoot, 'site-config.js'), resolve(out, 'site-config.js'));
const extDir = resolve(repoRoot, 'extension/ext');
if (!(await isDir(extDir))) throw new Error('extension/ext is missing');
const zip = await zipDir(extDir);
const zipSize = `${Math.max(1, Math.round(zip.length / 1024))} КБ`;
const amo = AMO_URL
  ? `<a class="btn-ghost btn" href="${AMO_URL}" rel="noopener">Установить из каталога Firefox</a>`
    + '<p class="fine">Расширение сейчас на проверке у Mozilla: первые сутки страница может не открываться. Тогда поставьте его архивом в Chrome или Яндекс Браузер или загрузите файл в студии.</p>'
  : '<span class="meta">Скоро в каталоге Firefox. Пока поставьте расширение в Chrome или Яндекс Браузер, либо загрузите файл в студии.</span>';
for (const [file, dir] of [['login.html', 'login'], ['register.html', 'register'], ['extension.html', 'extension']]) {
  const page = (await readFile(resolve(webRoot, file), 'utf8'))
    .replaceAll('__BASE__', base)
    .replaceAll('__ZIP_SIZE__', zipSize)
    .replace('<!--AMO-->', amo);
  await mkdir(resolve(out, dir), { recursive: true });
  await writeFile(resolve(out, dir, 'index.html'), page);
}
await writeFile(resolve(out, 'extension/klypix-extension.zip'), zip);
await cp(resolve(repoRoot, 'luna/assets/site'), resolve(out, 'assets/site'), { recursive: true });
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
