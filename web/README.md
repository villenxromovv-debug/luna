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

Вход и регистрация (`/login/`, `/register/` и форма на лендинге) без сервера. Пока `web/site-config.js` пустой, аккаунт хранится в этом браузере: пароль хешируется PBKDF2 и в localStorage не попадает открытым текстом. Чтобы переключить вход на Supabase Auth, впишите в `site-config.js` `SUPABASE_URL` и публичный `SUPABASE_ANON_KEY` (не service role). Google и Telegram на статической странице не подключены: для них нужны OAuth-ключи.

## Ограничения

Ссылки YouTube, TikTok, Twitch и Reels не скачиваются. Для YouTube можно запросить только oEmbed-превью. Ключ Gemini, Groq или OpenAI хранится в `localStorage` и нужен лишь для выбора клипов; Groq и OpenAI часто не пускают браузер из-за CORS. Whisper (`tiny` или `base`) качается в кэш браузера при первой расшифровке. Проекты лежат в IndexedDB.
