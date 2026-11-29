// E2E входа: локальный klypix-auth (wrangler dev, тестовые ключи Turnstile, код в ответе) + собранный сайт.
// Запуск: (cd ../auth-server && npx wrangler dev --port 8788) и затем: node scripts/e2e-auth.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.resolve(here, '../site-dist');
const authApi = process.env.AUTH_API || 'http://127.0.0.1:8788';
const shots = process.env.SHOTS || '/workspace/klypix-design/review/auth';
const port = 4173;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.webp': 'image/webp', '.jpg': 'image/jpeg' };

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  const file = path.normalize(path.join(site, url.endsWith('/') ? `${url}index.html` : url));
  if (!file.startsWith(site)) return res.writeHead(403).end();
  fs.readFile(file, (error, data) => {
    if (error) return res.writeHead(404).end('nf');
    let body = data;
    if (url === '/site-config.js') body = Buffer.from(data.toString().replace(/AUTH_API: '[^']*'/, `AUTH_API: '${authApi}'`));
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  });
});
await new Promise((r) => server.listen(port, '127.0.0.1', r));
const HOOK = process.env.TG_HOOK || 'local-hook-secret-123';
const tgSent = [];
const tgMock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    tgSent.push({ method: req.url.split('/').pop(), body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: {} }));
  });
});
await new Promise((r) => tgMock.listen(8799, '127.0.0.1', r));
fs.mkdirSync(shots, { recursive: true });

const killer = setTimeout(() => { console.error('e2e: таймаут 120 с'); process.exit(2); }, 120_000);
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const base = `http://127.0.0.1:${port}`;
const check = (cond, msg) => { if (!cond) throw new Error(`FAIL ${msg}`); console.log(`ok  ${msg}`); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function ready(page) {
  await page.waitForSelector('.kx-btn[data-kx-provider="telegram"]:not([disabled])', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[name="cf-turnstile-response"]')?.value, { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  await pause(600);
}

async function open(url, viewport) {
  const page = await browser.newPage();
  await page.setViewport(viewport || { width: 1440, height: 900 });
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
  await ready(page);
  return page;
}

const EMAIL = `e2e-${Date.now()}@example.com`;
const mobile = { width: 375, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
let failed = false;
try {
  // Кнопки видны сразу, даже пока сервер входа не ответил
  const slow = await browser.newPage();
  await slow.setViewport({ width: 1440, height: 900 });
  await slow.setRequestInterception(true);
  slow.on('request', (req) => {
    if (req.url().startsWith(`${authApi}/config`)) setTimeout(() => req.continue().catch(() => {}), 4000); else req.continue();
  });
  await slow.goto(`${base}/register/`, { waitUntil: 'domcontentloaded' });
  await slow.waitForSelector('.kx-btn[data-kx-provider="google"]', { timeout: 3000 });
  const early = await slow.$$eval('.kx-btn', (els) => els.map((el) => [el.textContent.trim(), el.getAttribute('aria-busy')]));
  check(early.length === 2 && early[0][0] === 'Продолжить с Google' && early[1][0] === 'Продолжить с Telegram' && early[0][1] === 'true', 'кнопки Google и Telegram видны сразу, до ответа сервера');
  await slow.close();

  for (const url of ['/', '/?auth=1', '/register/', '/login/']) {
    const p = await browser.newPage();
    await p.goto(`${base}${url}`, { waitUntil: 'networkidle2' });
    await p.waitForSelector('.kx-btn');
    check(await p.$('input[type="password"]') === null, `на ${url} нет полей пароля`);
    await p.close();
  }

  const page = await open(`${base}/register/`);
  check(await page.$('#register-form') === null, 'старая форма с паролем убрана');
  check((await page.$$('.kx-btn')).length === 2, 'кнопки Google и Telegram на месте');
  await page.screenshot({ path: `${shots}/register-1440.png`, fullPage: true });

  await page.type('.kx-email input', EMAIL);
  await page.click('.kx-email .kx-submit');
  await page.waitForSelector('.kx-verify:not([hidden])', { timeout: 15000 });
  const code = (await page.$eval('.auth-status', (el) => el.textContent)).match(/(\d{6})/)?.[1];
  check(Boolean(code), 'код отправлен (локально код показан в статусе)');
  await page.screenshot({ path: `${shots}/code-1440.png`, fullPage: true });
  await page.type('.kx-verify input', code === '000000' ? '111111' : '000000');
  await page.waitForFunction(() => /Неверный код/.test(document.querySelector('.auth-status').textContent), { timeout: 10000 });
  check(true, 'неверный код отклонён');
  await page.$eval('.kx-verify input', (el) => { el.value = ''; });
  const [nav1] = await Promise.all([
    page.waitForRequest((r) => r.isNavigationRequest() && r.url().includes('/studio/'), { timeout: 15000 }),
    page.type('.kx-verify input', code),
  ]);
  check(nav1.url().endsWith('/studio/?welcome=1'), 'новый пользователь попал в студию с ?welcome=1 (онбординг)');
  await page.waitForNavigation({ timeout: 15000 }).catch(() => {});
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('klypix.session.v1')));
  check(saved.email === EMAIL && saved.accessToken && saved.provider === 'email', 'сессия сохранена');
  const me = await fetch(`${authApi}/me`, { headers: { Authorization: `Bearer ${saved.accessToken}` } }).then((r) => r.json());
  check(me.user?.email === EMAIL, 'сервер узнаёт сессию (/me)');

  // повторный вход той же почтой: студия без ?welcome
  const p2 = await open(`${base}/login/`);
  await p2.screenshot({ path: `${shots}/login-1440.png`, fullPage: true });
  await p2.type('.kx-email input', EMAIL);
  await p2.click('.kx-email .kx-submit');
  await p2.waitForSelector('.kx-verify:not([hidden])', { timeout: 15000 });
  const code2 = (await p2.$eval('.auth-status', (el) => el.textContent)).match(/(\d{6})/)?.[1];
  const [nav2] = await Promise.all([
    p2.waitForRequest((r) => r.isNavigationRequest() && r.url().includes('/studio/'), { timeout: 15000 }),
    p2.type('.kx-verify input', code2),
  ]);
  check(nav2.url().endsWith('/studio/'), 'вернувшийся пользователь попал в студию без ?welcome');

  // Google: кнопка ведёт на accounts.google.com с нужными параметрами
  const p3 = await browser.newPage();
  await p3.setRequestInterception(true);
  let googleUrl = '';
  p3.on('request', (req) => {
    if (req.url().startsWith('https://accounts.google.com/o/oauth2')) { googleUrl = req.url(); req.abort(); } else req.continue();
  });
  await p3.goto(`${base}/login/`, { waitUntil: 'networkidle2' });
  await ready(p3);
  await p3.click('.kx-btn[data-kx-provider="google"]');
  await pause(1500);
  const gu = new URL(googleUrl);
  check(gu.searchParams.get('response_type') === 'id_token' && gu.searchParams.get('redirect_uri') === `${base}/login/` && gu.searchParams.get('nonce'), 'Google: верный адрес входа (id_token, redirect /login/, nonce)');

  // Telegram: вход через бота (Bot API заменён заглушкой на :8799, вебхук шлём сами)
  const hook = (message) => fetch(`${authApi}/telegram/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': HOOK },
    body: JSON.stringify({ update_id: Date.now(), message }),
  });
  const tgUser = 4000 + (Date.now() % 100000);
  const from = { id: tgUser, is_bot: false, first_name: 'Тест', username: 'klypix_e2e' };
  const t = await open(`${base}/login/`);
  check((await t.$eval('.kx-btn[data-kx-provider="telegram"]', (el) => el.href)).startsWith('https://t.me/KlypixLoginBot?start='), 'Telegram: кнопка — ссылка t.me/KlypixLoginBot?start=…');
  check(await t.evaluate(() => !window.Telegram), 'старый виджет Telegram не загружается');
  const tabP = new Promise((resolve) => browser.once('targetcreated', resolve));
  await t.click('.kx-btn[data-kx-provider="telegram"]');
  const tab = await Promise.race([tabP, pause(4000).then(() => null)]);
  check(tab && tab.url().startsWith('https://t.me/KlypixLoginBot?start='), 'Telegram: открылась вкладка t.me с ботом');
  if (tab) (await tab.page())?.close().catch(() => {});
  await t.bringToFront();
  await t.waitForSelector('.kx-tg-wait:not([hidden]) .kx-qr-box svg', { timeout: 10000 });
  check(true, 'экран ожидания с QR-кодом');
  await pause(500);
  await t.screenshot({ path: `${shots}/tg-wait-1440.png`, fullPage: true });
  const token = new URL(await t.$eval('.kx-tg-again', (el) => el.href)).searchParams.get('start');
  tgSent.length = 0;
  await hook({ message_id: 1, from, chat: { id: tgUser, type: 'private' }, text: `/start ${token}` });
  check(tgSent.some((m) => m.body.reply_markup?.keyboard?.[0]?.[0]?.request_contact), 'бот: приветствие с кнопкой «Поделиться контактом»');
  await t.waitForFunction(() => /Бот открыт/.test(document.querySelector('.kx-tg-title').textContent), { timeout: 8000 });
  check(true, 'сайт видит, что бот открыт');
  const [tnav] = await Promise.all([
    t.waitForRequest((r) => r.isNavigationRequest() && r.url().includes('/studio/'), { timeout: 15000 }),
    hook({ message_id: 2, from, chat: { id: tgUser, type: 'private' }, contact: { phone_number: '79990001122', first_name: 'Тест', user_id: tgUser } }),
  ]);
  check(tnav.url().endsWith('/studio/?welcome=1'), 'после контакта сайт сам вошёл: новый пользователь → /studio/?welcome=1');
  await t.waitForNavigation({ timeout: 10000 }).catch(() => {});
  await pause(1500);
  const tsess = await t.evaluate(() => JSON.parse(localStorage.getItem('klypix.session.v1')));
  check(tsess.provider === 'telegram' && tsess.name === 'Тест', 'сессия Telegram сохранена');

  // 375: экран ожидания без QR, затем вход по ссылке «Вернуться на Klypix» в другом браузере
  const ctx = await browser.createBrowserContext();
  const tm = await ctx.newPage();
  await tm.setViewport(mobile);
  await tm.goto(`${base}/login/`, { waitUntil: 'networkidle2' });
  await ready(tm);
  await tm.click('.kx-btn[data-kx-provider="telegram"]');
  await tm.waitForSelector('.kx-tg-wait:not([hidden])', { timeout: 10000 });
  check(await tm.$eval('.kx-qr', (el) => getComputedStyle(el).display === 'none'), 'на телефоне QR скрыт');
  await pause(500);
  await tm.bringToFront();
  await tm.screenshot({ path: `${shots}/tg-wait-375.png`, fullPage: true });
  const token2 = new URL(await tm.$eval('.kx-tg-again', (el) => el.href)).searchParams.get('start');
  await tm.close();
  await hook({ message_id: 3, from, chat: { id: tgUser, type: 'private' }, text: `/start ${token2}` });
  tgSent.length = 0;
  await hook({ message_id: 4, from, chat: { id: tgUser, type: 'private' }, contact: { phone_number: '79990001122', first_name: 'Тест', user_id: tgUser } });
  const back = tgSent.map((m) => m.body.reply_markup?.inline_keyboard?.[0]?.[0]?.url).find(Boolean);
  check(/\/login\/\?tg=/.test(back || ''), 'бот: «Готово!» с кнопкой «Вернуться на Klypix»');
  const ctx2 = await browser.createBrowserContext();
  const lp = await ctx2.newPage();
  const [lnav] = await Promise.all([
    lp.waitForRequest((r) => r.isNavigationRequest() && r.url().includes('/studio/'), { timeout: 15000 }),
    lp.goto(back, { waitUntil: 'domcontentloaded' }),
  ]);
  check(lnav.url().endsWith('/studio/'), 'ссылка ?tg= выполнила вход: вернувшийся пользователь → /studio/');
  const again = await fetch(`${authApi}/telegram/link`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ key: new URL(back).searchParams.get('tg') }) }).then((r) => r.json());
  check(again.status === 'used' && !again.token, 'ссылка одноразовая');
  await ctx.close();
  await ctx2.close();

  // нижняя карточка лендинга: быстрые кнопки
  const lc = await open(`${base}/`);
  check((await lc.$$('.auth-card .kx-btn')).length === 2, 'в карточке внизу лендинга есть кнопки Google и Telegram');

  const m = await open(`${base}/register/`, mobile);
  await m.evaluate(() => localStorage.clear());
  await m.reload({ waitUntil: 'networkidle2' });
  await ready(m);
  await m.screenshot({ path: `${shots}/register-375.png`, fullPage: true });
  await m.screenshot({ path: `${shots}/register-quick-375.png`, fullPage: true });

  const g = await open(`${base}/?auth=1`);
  check(await g.$('#gate-email') === null && (await g.$$('#gate .kx-btn')).length === 2, 'гейт на лендинге: быстрые кнопки и почта, без паролей');
  await g.$eval('#gate', (el) => el.scrollIntoView({ block: 'center' }));
  await pause(500);
  const box = await g.$eval('#gate', (el) => { const r = el.getBoundingClientRect(); return { y: Math.max(0, r.top + window.scrollY - 200), h: r.height + 280 }; });
  await g.screenshot({ path: `${shots}/gate-quick-1440.png`, clip: { x: 0, y: box.y, width: 1440, height: box.h } });
  const gm = await open(`${base}/?auth=1`, mobile);
  await gm.$eval('#gate', (el) => el.scrollIntoView({ block: 'start' }));
  await pause(500);
  await gm.screenshot({ path: `${shots}/gate-quick-375.png` });
  console.log('E2E входа пройден');
} catch (error) {
  failed = true;
  console.error(error.message);
} finally {
  clearTimeout(killer);
  await browser.close();
  server.close();
  tgMock.close();
  process.exit(failed ? 1 : 0);
}
