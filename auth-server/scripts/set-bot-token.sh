#!/usr/bin/env bash
# Новый токен бота → секрет Worker → вебхук. Ничего секретного не печатает.
# Токен заранее положить в файл с правами 600: /home/box/secrets/telegram-bot-token.txt
# Использование: bash scripts/set-bot-token.sh [файл_токена]
set -euo pipefail
set +x
cd "$(dirname "$0")/.."
TOKEN_FILE="${1:-/home/box/secrets/telegram-bot-token.txt}"
HOOK_FILE="${HOOK_FILE:-/home/box/secrets/telegram-webhook-secret.txt}"
AUTH_URL="${AUTH_URL:-https://klypix-auth.klypixklypixklypix.workers.dev}"
WRANGLER="${WRANGLER:-npx wrangler}"
token="$(tr -d '\r\n' < "$TOKEN_FILE")"
[[ "$token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "Неверный формат токена"; exit 1; }
me="$(printf 'url = "https://api.telegram.org/bot%s/getMe"' "$token" | curl -s -K -)"
if [[ "$(printf '%s' "$me" | jq -r .ok)" != "true" ]]; then echo "Telegram не принял токен: $(printf '%s' "$me" | jq -r .description)"; exit 1; fi
echo "Бот: @$(printf '%s' "$me" | jq -r .result.username)"
printf '%s' "$token" | $WRANGLER secret put TELEGRAM_BOT_TOKEN >/dev/null && echo "Секрет TELEGRAM_BOT_TOKEN обновлён"
unset token me
if [[ ! -s "$HOOK_FILE" ]]; then
  (umask 077; head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40 > "$HOOK_FILE")
  $WRANGLER secret put TELEGRAM_WEBHOOK_SECRET < "$HOOK_FILE" >/dev/null && echo "Секрет TELEGRAM_WEBHOOK_SECRET создан"
fi
sleep 5
printf 'X-Setup-Key: %s' "$(cat "$HOOK_FILE")" | curl -s -X POST "$AUTH_URL/telegram/setup" -H @- | jq .
