# Браузерная студия Klypix

Статическая сборка: загрузка файла, обрезка по таймкоду, кадр 9:16 / 1:1 / 3:4, Whisper в браузере, субтитры и MP4. Видео не отправляется на сервер. Серверное приложение в `luna/` не заменяется.

Публичные адреса:

- https://villenxromovv-debug.github.io/luna/
- https://villenxromovv-debug.github.io/luna/studio/

## Локально

```bash
cd web
npm ci
npm test
npm run dev
```

Откройте http://127.0.0.1:5173/ . Dev-сервер отдаёт COOP/COEP, поэтому `ffmpeg.wasm` работает без service worker.

Сборка всего сайта (лендинг + `/studio/`):

```bash
npm run build:site
```

Каталог `site-dist/` можно раздать любым статическим сервером. На GitHub Pages изоляцию включает `coi-serviceworker.js` (заголовки Pages не ставит). Для Cloudflare Pages в корне сборки лежит `_headers` с `Cross-Origin-Opener-Policy` и `Cross-Origin-Embedder-Policy: credentialless`.

## Ограничения

Ссылки YouTube, TikTok, Twitch и Reels не скачиваются. Для YouTube можно запросить только oEmbed-превью. Ключ Gemini, Groq или OpenAI хранится в `localStorage` и нужен лишь для выбора клипов; Groq и OpenAI часто не пускают браузер из-за CORS. Whisper (`tiny` или `base`) качается в кэш браузера при первой расшифровке. Проекты лежат в IndexedDB.
