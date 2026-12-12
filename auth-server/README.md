# klypix-auth — вход в Klypix (бесплатно)

Cloudflare Worker на бесплатном плане + база D1 (бесплатно). Адрес: https://auth.klypix.ru — свой поддомен: `workers.dev` у провайдеров в РФ не открывается

- **Google**: кнопка ведёт на accounts.google.com (`response_type=id_token`), Google возвращает на `https://klypix.ru/login/`, Worker проверяет подпись ID-токена, `aud`, `iss`, срок и `nonce`. Нужен только Client ID (он публичный), секрет Google не нужен.
- **Telegram — через бота @KlypixLoginBot** (без ввода телефона на сайте):
  1. Сайт придумывает одноразовый токен и секретный ключ опроса, кнопка «Продолжить с Telegram» — ссылка `t.me/KlypixLoginBot?start=<токен>` (вкладка на компьютере плюс QR-код, приложение на телефоне). Сайт регистрирует заявку `POST /telegram/start` (5 минут) и показывает «Ждём подтверждения в Telegram…».
  2. Бот (вебхук `POST /telegram/webhook`, заголовок `X-Telegram-Bot-Api-Secret-Token`) на `/start <токен>` здоровается и показывает кнопку «📱 Поделиться контактом».
  3. Контакт принимается, только если `contact.user_id == from.id`. Аккаунт находится или создаётся по id Telegram (имя, username, телефон), заявка подтверждается, бот присылает «Готово!» с кнопкой «Вернуться на Klypix» (`/login/?tg=<ключ ссылки>`).
  4. Сайт опрашивает `POST /telegram/poll` раз в 2 с (и при возврате на вкладку) и меняет подтверждённую заявку на сессию. Ссылка из бота делает то же через `POST /telegram/link`. Сессия выдаётся один раз.
  Лимиты: 15 заявок на IP за 10 минут, 10 `/start` и 10 контактов на пользователя Telegram в час. Заявку, открытую одним аккаунтом Telegram, не подтвердить другим.
  Старый `POST /telegram` (Login Widget) пока оставлен для совместимости.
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
| `POST /telegram/start` | `{token, pollKey}` → заявка на вход через бота |
| `POST /telegram/poll` | `{token, pollKey}` → `pending` / `expired` / `used` или сессия |
| `POST /telegram/link` | `{key}` из кнопки бота → сессия |
| `POST /telegram/webhook` | вебхук Bot API (секретный заголовок) |
| `POST /telegram/setup` | Worker сам ставит вебхук, команды и описание бота (заголовок `X-Setup-Key`) |
| `POST /telegram` | старый Login Widget (совместимость) |
| `GET /me` | `Authorization: Bearer <token>` |

POST принимаются только с адресов из `ALLOWED_ORIGINS`.

## Секреты (только `wrangler secret put`, никогда в репозиторий)

| Имя | Что |
|---|---|
| `SESSION_SECRET` | уже задан |
| `TURNSTILE_SECRET` | уже задан (виджет «Klypix вход», домены klypix.ru, www.klypix.ru, klypix.khrom.space) |
| `TELEGRAM_BOT_TOKEN` | токен от @BotFather. Копия на ПК: `~/.dsh/secrets/klypix-telegram-bot-token.txt` |
| `TELEGRAM_WEBHOOK_SECRET` | секрет вебхука, копия в `~/.dsh/secrets/klypix-telegram-webhook-secret.txt` |
| `MAIL_API_KEY` | ключ Resend или Brevo, копия в `~/.dsh/secrets/klypix-mail-api-key.txt` |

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
npx wrangler d1 execute klypix-auth --remote --file migrations/0002_telegram_bot.sql -y   # уже применено
npx wrangler deploy
```

Перед выкладкой полезно `npx wrangler deploy --dry-run`: предупреждений о конфиге быть не должно. Так заметно, если `routes` или `workers_dev` попали ниже таблицы `[[d1_databases]]` — тогда wrangler их молча не читает, и Worker уходит только на workers.dev.
