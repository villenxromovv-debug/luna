# Klypix: запуск как публичный сервис

Локальная студия остаётся как была. Ниже режим, в котором приложение живёт на своём ПК
и отдаётся наружу через туннель.

## Схема

```
Браузер -> туннель -> 127.0.0.1:8010 (auth_gate.py, пароль) -> 127.0.0.1:8000 (uvicorn)
```

Пароль от гейта лежит в `%USERPROFILE%\.luna-remote\password.txt`, логин любой.
Гейт нужен на время закрытой беты: он закрывает вообще всё, включая API и файлы.

Ограничения гейта: 240 запросов в минуту с одного IP и 12 неудачных попыток пароля в минуту,
дальше ответ 429 с `Retry-After`. Это защита от подбора пароля и простого флуда.

## Запуск

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\start_klypix.ps1
```

Скрипт поднимает сервер и гейт без окна консоли, пишет логи в `deploy\logs\`. Если порт уже
занят, второй процесс не запускается.

Автозапуск при входе в Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\install_autostart.ps1
# отключить
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\install_autostart.ps1 -Remove
```

## Режимы

| Переменная | Что делает |
|---|---|
| `KLYPIX_LOCK_API=1` | Все `/api/*`, `/output/*`, `/media-vault/*` требуют сессию. Включено в `start_klypix.ps1`. |
| `KLYPIX_SECRET` | Соль для хешей сессионных токенов. Берётся из файла пароля. |
| `KLYPIX_ADMIN_EMAILS` | Почты, которые всегда админы. Пусто: первый зарегистрированный становится админом. |
| `KLYPIX_DB_PATH` | Путь к SQLite с аккаунтами и аналитикой. По умолчанию `data/klypix.db`. |
| `KLYPIX_TELEGRAM_TOKEN` | Токен бота для входа через Telegram. Без него кнопки нет. |
| `KLYPIX_TELEGRAM_BOT` | Имя бота без `@`. |
| `KLYPIX_GOOGLE_CLIENT_ID` / `_SECRET` | OAuth для входа через Google. Redirect: `https://<домен>/auth/google/callback`. |
| `LUNA_ALLOWED_HOSTS` | Имена хостов, на которые приложение отвечает. Публичный домен добавить сюда. |

## Туннель

Cloudflare Tunnel на этой сети не проходит: провайдер обрывает соединение, Cloudflare отдаёт
ошибку 1033 и не видит коннектор. Проверено на именованном и быстром туннеле, с QUIC и HTTP/2.
Рабочий вариант: Tailscale Funnel, включается в админке тенанта один раз.
Свой домен поверх Funnel не работает (сертификат на `*.ts.net`), для него нужен VPS-релей.

## Обновление кода

```
код -> перезапустить сервер (Stop-Process python + start_klypix.ps1)
```

Статику и шаблоны сервер читает с диска на каждый запрос, для них перезапуск не нужен.
