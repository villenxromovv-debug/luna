# Браузерная студия Klypix

Статическая сборка: загрузка файла, обрезка по таймкоду, кадр 9:16 / 1:1 / 3:4, Whisper в браузере, субтитры и MP4. Видео не отправляется на сервер. Серверное приложение в `luna/` не заменяется.

Публичные адреса (домен `klypix.khrom.space`, корень сайта `/`):

- https://klypix.khrom.space/
- https://klypix.khrom.space/studio/

`SITE_BASE` задаёт префикс. По умолчанию `/`, студия тогда живёт на `/studio/`. Для старого адреса GitHub Pages: `SITE_BASE=/luna/ npm run build:site`.

## Локально

```bash
cd web
npm ci
npm test
npm run dev
```

Студия: http://127.0.0.1:5173/studio/ . Dev-сервер отдаёт COOP/COEP, поэтому `ffmpeg.wasm` работает без service worker.

Сборка всего сайта (лендинг в корне и студия в `/studio/`):

```bash
npm run build:site
```

В корне `site-dist/` лежит `CNAME` со значением `klypix.khrom.space`. Каталог можно раздать любым статическим сервером. На GitHub Pages изоляцию включает `coi-serviceworker.js` (заголовки Pages не ставит). Для Cloudflare Pages в корне сборки лежит `_headers` с `Cross-Origin-Opener-Policy` и `Cross-Origin-Embedder-Policy: credentialless`.

Вход и регистрация (`/login/`, `/register/` и гейт на лендинге) идут через бесплатный Worker `klypix-auth` (каталог `auth-server/`): Google, Telegram и код на почту, перед письмом галочка Cloudflare Turnstile. Адрес Worker задаёт `AUTH_API` в `web/site-config.js`. Кнопки Google и Telegram появляются сами, когда в Worker заданы `GOOGLE_CLIENT_ID` и `TELEGRAM_BOT_TOKEN`, пересобирать сайт не нужно. Если `AUTH_API` пуст, работает старый вход паролем (Supabase или аккаунт в этом браузере). E2E входа: `node scripts/e2e-auth.mjs` (см. `auth-server/README.md`).

## Ограничения

Ссылки YouTube, TikTok, Twitch и Reels не скачиваются. Для YouTube можно запросить только oEmbed-превью. Ключ Gemini, Groq или OpenAI хранится в `localStorage` и нужен лишь для выбора клипов; Groq и OpenAI часто не пускают браузер из-за CORS. Whisper (`tiny` или `base`) качается в кэш браузера при первой расшифровке. Проекты лежат в IndexedDB.
