# Браузерная студия Klypix

Статическая сборка: вставьте ссылку или загрузите файл — обрезка по таймкоду, кадр 9:16 / 1:1 / 3:4, Whisper в браузере, субтитры и MP4. Видео не отправляется на сервер. Серверное приложение в `luna/` не заменяется.

Адрес: https://klypix.ru/studio/ (корень сайта — лендинг). `SITE_BASE` задаёт префикс, по умолчанию `/`.

## Вход

Вход и регистрация (`/login/`, `/register/` и карточка на лендинге) идут через Worker `klypix-auth` (см. `../auth-server/`), адрес задаёт `AUTH_API` в `site-config.js` — https://auth.klypix.ru. Если `AUTH_API` пуст, аккаунт хранится в этом браузере: пароль хешируется PBKDF2, в localStorage открытого текста нет. Чтобы переключить запасной режим на Supabase Auth, впишите в `site-config.js` `SUPABASE_URL` и публичный `SUPABASE_ANON_KEY` (не service role).

## Ссылки на видео

`web/src/link.js`: расширение браузера (`../extension/`) качает видео с устройства пользователя; если его нет — сервер ссылок `LINK_SERVER` (см. `../link-server/`), он пускает только вошедших и понимает только YouTube. Не вышло — студия предлагает загрузить файл или поставить расширение (`/extension/`). Ссылка, вставленная на лендинге, открывается в студии сама.

## Локально

```bash
cd web
npm ci
npm test
npm run dev
```

Студия: http://127.0.0.1:5173/studio/ . Dev-сервер отдаёт COOP/COEP, поэтому `ffmpeg.wasm` работает без service worker.

Сборка всего сайта (лендинг в корне, студия в `/studio/`, страницы входа и расширения):

```bash
npm run build:site
```

В корне `site-dist/` лежит `CNAME` со значением `klypix.ru`. Каталог можно раздать любым статическим сервером. На GitHub Pages изоляцию включает `coi-serviceworker.js` (заголовки Pages не ставит). Для Cloudflare Pages в корне сборки лежит `_headers` с `Cross-Origin-Opener-Policy` и `Cross-Origin-Embedder-Policy: credentialless`.

## Ограничения

Без расширения открываются YouTube (через сервер ссылок) и клипы Twitch (браузер качает их сам: API и байты Twitch отдаются любому источнику); TikTok, VK и Instagram — с расширением. Ключ Gemini, Groq или OpenAI хранится в `localStorage` и нужен лишь для выбора клипов; Groq и OpenAI часто не пускают браузер из-за CORS. Whisper (`tiny` или `base`) качается в кэш браузера при первой расшифровке, фрагмент — не длиннее 20 минут. Экспорт MP4 требует WebCodecs (Chrome, Edge). Проекты лежат в IndexedDB этого устройства и видны только тому аккаунту, под которым сохранены.
