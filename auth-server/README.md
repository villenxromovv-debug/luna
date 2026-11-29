# klypix-auth — вход в Klypix (бесплатно)

Cloudflare Worker на бесплатном плане + база D1 (бесплатно). Адрес: https://klypix-auth.klypixklypixklypix.workers.dev

- **Google**: кнопка ведёт на accounts.google.com (`response_type=id_token`), Google возвращает на `https://klypix.ru/login/`, Worker проверяет подпись ID-токена, `aud`, `iss`, срок и `nonce`. Нужен только Client ID (он публичный), секрет Google не нужен.
- **Telegram**: `Telegram.Login.auth` (официальный Login Widget), Worker проверяет HMAC-подпись токеном бота.
- **Почта**: 6-значный код письмом (10 минут, 5 попыток, повтор через 60 с, до 8 писем на адрес в сутки, общий суточный потолок `MAIL_DAILY_LIMIT`). Письма шлёт Resend или Brevo по API (бесплатные тарифы).
- **Turnstile**: галочка Cloudflare перед отправкой кода, проверка `siteverify` на сервере (успех, `action=auth`, hostname из `TURNSTILE_HOSTNAMES`). Токен одноразовый.
- Сессия: JWT HS256 на 30 дней (`SESSION_SECRET`), `GET /me` проверяет.

## Маршруты

| | |
|---|---|
| `GET /config` | публичные настройки: sitekey Turnstile, Google Client ID, id бота, включена ли почта |
| `POST /email/start` | `{email, turnstile}` → письмо с кодом |
| `POST /email/verify` | `{email, code}` → `{token, expiresAt, created, user}` |
| `POST /google` | `{idToken, nonce}` → сессия |
| `POST /telegram` | `{user}` (данные виджета) → сессия |
| `GET /me` | `Authorization: Bearer <token>` |

POST принимаются только с адресов из `ALLOWED_ORIGINS`.

## Секреты (только `wrangler secret put`, никогда в репозиторий)

| Имя | Что |
|---|---|
| `SESSION_SECRET` | уже задан |
| `TURNSTILE_SECRET` | уже задан (виджет «Klypix вход», домены klypix.ru, www.klypix.ru, klypix.khrom.space) |
| `TELEGRAM_BOT_TOKEN` | токен от @BotFather |
| `MAIL_API_KEY` | ключ Resend или Brevo |

Ввод без вывода на экран: `npx wrangler secret put TELEGRAM_BOT_TOKEN` (wrangler спросит значение скрыто).

## Локально

```bash
cd auth-server
cp .dev.vars.example .dev.vars        # тестовые ключи Turnstile, код показывается на странице
npx wrangler d1 execute klypix-auth --local --file schema.sql -y
npx wrangler dev --port 8788
# в другом терминале
cd web && npm ci && npm run build:site && node scripts/e2e-auth.mjs
```

Тесты Worker: `cd auth-server && npm test` (Node 22.13+).

## Деплой

```bash
cd auth-server
npx wrangler d1 execute klypix-auth --remote --file schema.sql -y   # один раз
npx wrangler deploy
```
