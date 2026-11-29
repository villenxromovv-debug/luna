# Расширение Klypix

`ext/` — готовое расширение MV3 (Chrome, Яндекс Браузер, Edge, Opera, Firefox 140+). `ext/bridge.js` собран из `src/`.

Как работает: `content.js` на klypix.ru встраивает скрытую `bridge.html`; она качает видео с IP пользователя (YouTube до 1080p: отдельные дорожки, склейка mediabunny без перекодирования; TikTok; VK; Instagram при входе) и отдаёт `Blob` странице через `postMessage`. Сервер не нужен.

## Сборка (воспроизводимая)

Нужны Node.js 22+ и npm 10+. Версии зависимостей закреплены в `package-lock.json`.

```
npm ci
npm run build           # ext/bridge.js из src/bridge.js + src/mux.js (esbuild 0.28.2, youtubei.js 18.3.0, mediabunny 1.66.5)
npm run build:firefox   # firefox/: то же, manifest с background.scripts
```

Собранный `ext/bridge.js` побайтно совпадает с тем, что лежит в репозитории.

Расширение распространяется только через каталоги (Firefox AMO, позже Edge Add-ons). Архив для ручной установки сайт больше не раздаёт.
