import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.resolve(here, '../site-dist');
const artifacts = '/opt/cursor/artifacts';
const outFile = '/tmp/klypix-export.mp4';
const fixture = '/tmp/klypix-fixture.mp4';
const port = 4173;

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.map': 'application/json',
};

function serve(root) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent((req.url || '/').split('?')[0]);
      let rel = url.endsWith('/') ? `${url}index.html` : url;
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root)) {
        res.writeHead(403);
        res.end('no');
        return;
      }
      fs.readFile(file, (error, data) => {
        if (error) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': types[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
        });
        res.end(data);
      });
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function waitIsolated(page) {
  const start = Date.now();
  while (Date.now() - start < 30_000) {
    try {
      const isolated = await page.evaluate(() => window.crossOriginIsolated === true);
      if (isolated) return;
    } catch {
      /* the service worker reloads the page */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('crossOriginIsolated did not become true');
}

async function dump(page, label) {
  const info = await page.evaluate(() => ({
    phase: document.body.dataset.phase,
    isolated: document.body.dataset.isolated,
    status: document.getElementById('status')?.textContent || '',
    log: document.getElementById('log')?.textContent || '',
    transcript: document.getElementById('transcript')?.innerText || '',
  })).catch((error) => ({ error: String(error) }));
  console.log(`\n--- ${label} ---\n`, JSON.stringify(info, null, 2));
  return info;
}

const server = await serve(site);
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const page = await browser.newPage();
page.setDefaultTimeout(240_000);
await page.setViewport({ width: 1280, height: 900 });
page.on('console', (msg) => console.log(`[browser] ${msg.type()}: ${msg.text()}`));
page.on('pageerror', (error) => console.log(`[pageerror] ${error.message}`));

try {
  await mkdir(artifacts, { recursive: true });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  const landingHtml = await page.content();
  if (landingHtml.includes('/luna/')) throw new Error('landing still references /luna/');
  if (!landingHtml.includes('href="/studio/"')) throw new Error('landing does not link to /studio/');
  if (!landingHtml.includes('src="/assets/')) throw new Error('landing assets are not rooted at /');
  await page.screenshot({ path: path.join(artifacts, 'landing.png'), fullPage: true });
  await page.goto(`http://127.0.0.1:${port}/register/`, { waitUntil: 'domcontentloaded' });
  // Вход без пароля (Google, Telegram, код на почту) проверяет scripts/e2e-auth.mjs. Здесь просто кладём сессию.
  if (await page.$('input[type="password"]')) throw new Error('register page still has a password field');
  await page.evaluate(() => {
    localStorage.setItem('klypix.session.v1', JSON.stringify({ id: 'e2e', email: 'clip@example.com', provider: 'email', expiresAt: Date.now() + 3600_000 }));
    location.assign('/studio/');
  });
  await page.waitForFunction(() => location.pathname.startsWith('/studio'), { timeout: 20_000 });
  await page.goto(`http://127.0.0.1:${port}/studio/`, { waitUntil: 'domcontentloaded' });
  const moduleSrc = await page.$eval('script[type="module"]', (el) => el.src);
  const coiSrc = await page.$eval('script[src*="coi-serviceworker"]', (el) => el.src);
  if (!moduleSrc.includes('/studio/assets/')) throw new Error(`studio bundle is not under /studio/: ${moduleSrc}`);
  if (!coiSrc.endsWith('/studio/coi-serviceworker.js')) throw new Error(`coi script scope is wrong: ${coiSrc}`);
  await waitIsolated(page);
  await page.waitForSelector('#drop');
  await page.screenshot({ path: path.join(artifacts, 'studio-empty.png'), fullPage: false });

  const input = await page.$('#file');
  await input.uploadFile(fixture);
  await page.waitForFunction(() => document.body.dataset.phase === 'ready');
  await page.select('#lang', 'en');
  await page.$eval('#trim-start', (el) => {
    el.value = '0.40';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.$eval('#trim-end', (el) => {
    el.value = '6.20';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.click('[data-crop="blur"]');
  await page.click('[data-style="plate"]');
  await page.screenshot({ path: path.join(artifacts, 'studio-loaded.png') });

  await page.click('#transcribe');
  await page.waitForFunction(() => {
    const phase = document.body.dataset.phase;
    return phase === 'transcribed' || phase === 'error';
  }, { timeout: 240_000 });
  const afterSpeech = await dump(page, 'after transcribe');
  await page.screenshot({ path: path.join(artifacts, 'studio-transcript.png'), fullPage: true });
  if (afterSpeech.phase !== 'transcribed') {
    throw new Error(`transcription failed: ${afterSpeech.status}`);
  }
  if (!/FFmpeg извлёк/.test(afterSpeech.log || '')) {
    throw new Error('ffmpeg.wasm did not extract audio');
  }
  if ((afterSpeech.transcript || '').trim().length < 8) {
    throw new Error('transcript is empty');
  }

  await page.click('#export');
  await page.waitForFunction(() => {
    const phase = document.body.dataset.phase;
    return phase === 'exported' || phase === 'error';
  }, { timeout: 240_000 });
  const afterExport = await dump(page, 'after export');
  await page.screenshot({ path: path.join(artifacts, 'studio-exported.png'), fullPage: true });
  if (afterExport.phase !== 'exported') throw new Error(`export failed: ${afterExport.status}`);

  const bytes = await page.evaluate(async () => {
    const href = document.querySelector('#download').href;
    const buffer = await (await fetch(href)).arrayBuffer();
    return Array.from(new Uint8Array(buffer));
  });
  await writeFile(outFile, Buffer.from(bytes));
  await new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', outFile], { stdio: 'inherit' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffprobe ${code}`))));
  });
  console.log('e2e ok', bytes.length);
} finally {
  await browser.close();
  server.close();
}
