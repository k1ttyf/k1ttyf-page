# k1ttyf-lastfm (Spotify Now Playing)

Прокси к Spotify Web API для окошка «Listening now». Секреты хранятся в воркере и на сайт не попадают.

Адрес: `https://api.k1ttyf.xyz/lastfm/now-playing`

## Получение `SPOTIFY_REFRESH_TOKEN` (один раз)

1. Откройте [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) → **Create app**.
2. В поле **Redirect URIs** укажите `http://127.0.0.1:8888/callback` *(Spotify требует `127.0.0.1` вместо `localhost`)*, отметьте **Web API** и сохраните.
3. В настройках приложения скопируйте **Client ID** и **Client Secret**.
4. Подставьте свой `CLIENT_ID` и откройте ссылку в браузере:

   ```text
   https://accounts.spotify.com/authorize?client_id=ВАШ_CLIENT_ID&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A8888%2Fcallback&scope=user-read-currently-playing
   ```

   После подтверждения браузер перенаправит на `http://127.0.0.1:8888/callback?code=...` (страница не откроется — это нормально). Скопируйте значение `code` из адресной строки.
5. Обменяйте `code` на `refresh_token`:

   **PowerShell:**
   ```powershell
   $pair = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("ВАШ_CLIENT_ID:ВАШ_CLIENT_SECRET"))
   Invoke-RestMethod -Method Post -Uri "https://accounts.spotify.com/api/token" `
     -Headers @{ Authorization = "Basic $pair" } `
     -ContentType "application/x-www-form-urlencoded" `
     -Body "grant_type=authorization_code&code=ВАШ_CODE&redirect_uri=http%3A%2F%2F127.0.0.1%3A8888%2Fcallback"
   ```

   **curl (bash / macOS / Linux):**
   ```sh
   curl -X POST https://accounts.spotify.com/api/token \
     -u "ВАШ_CLIENT_ID:ВАШ_CLIENT_SECRET" \
     -d "grant_type=authorization_code" \
     -d "code=ВАШ_CODE" \
     -d "redirect_uri=http://127.0.0.1:8888/callback"
   ```

   Скопируйте поле `refresh_token` из ответа.

## Установка и деплой

Нужны Node.js 18+ и аккаунт Cloudflare с доменом `k1ttyf.xyz`.

```sh
cd worker
npx wrangler login
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
npx wrangler secret put SPOTIFY_REFRESH_TOKEN
npx wrangler deploy
```

*(Если раньше был задан ключ Last.fm, его можно удалить: `npx wrangler secret delete LASTFM_KEY`.)*

`deploy` сам создаст `api.k1ttyf.xyz`, сертификат выпускается пару минут. Потом откройте адрес выше: должен прийти JSON с `"playing"`.

## Настройки

- Секреты воркера: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REFRESH_TOKEN`.
- Сайты, которым разрешены запросы: `ALLOWED_ORIGINS` в `src/index.js`.

После правок кода снова выполните `npx wrangler deploy`. При смене секретов через `npx wrangler secret put` повторный деплой не нужен.

## Локально

Создайте `worker/.dev.vars`:

```ini
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
SPOTIFY_REFRESH_TOKEN=...
```

И запустите `npx wrangler dev` (порт 8787).
Чтобы сайт брал данные отсюда, поменяйте `ENDPOINT` в `assets/js/lastfm.js`.

## Логи и диагностика

В `wrangler.toml` включён `[observability]`, поэтому все ошибки `now-playing error: ...` сохраняются автоматически (без секретов и токенов).

### Где смотреть логи

1. **В панели Cloudflare (задним числом, история логов):**
   Откройте **Cloudflare Dashboard → Workers & Pages → k1ttyf-lastfm → Logs** (вкладка **Workers Logs** / **Real-time Logs**).
2. **В терминале (в реальном времени):**
   ```sh
   cd worker
   npx wrangler tail
   ```
   Пока команда запущена, откройте `https://api.k1ttyf.xyz/lastfm/now-playing` в браузере — запрос и текст ошибки сразу появятся в консоли. Чтобы видеть только проблемные вызовы или искать по тексту:
   ```sh
   npx wrangler tail --search "now-playing error"
   ```

### Расшифровка частых ошибок в логах

- `missing env: SPOTIFY_...` — не задан один из секретов через `npx wrangler secret put` (или в `.dev.vars` при локальном запуске).
- `spotify token 400: invalid_grant - ...` — неверный или отозванный `SPOTIFY_REFRESH_TOKEN` (нужно заново выпустить `refresh_token`).
- `spotify token 401: invalid_client - ...` — неверная пара `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET`.
- `spotify currently-playing 403: Insufficient client scope` — токен получен без scope `user-read-currently-playing`.
- `spotify currently-playing 403: Check settings on developer.spotify.com/dashboard...` — приложение Spotify в режиме Development Mode, а аккаунт не добавлен в разделе **User Management** в настройках приложения.
- `spotify currently-playing 429` — превышен лимит запросов к Spotify API.

### Другие проблемы

- Адрес `api.k1ttyf.xyz` не открывается после первого деплоя: подождите выпуск SSL-сертификата пару минут. Если в DNS уже была старая запись `api`, удалите её и задеплойте снова.
- Ошибка CORS в браузере: сайт открыт с домена, которого нет в `ALLOWED_ORIGINS` в `src/index.js`.
