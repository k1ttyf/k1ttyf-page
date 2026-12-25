# k1ttyf-lastfm (Spotify + Live Audio Sync)

Cloudflare Worker для карточки «Listening now» и синхронного воспроизведения текущего трека на сайте (`Spotify API → ISRC → Feature.FM → YT-DLP API → Page`). Ключи и куки хранятся в секретах воркера и на сайт не попадают.

Маршруты:
- `https://api.k1ttyf.xyz/now-playing` — метаданные текущего трека, таймкод и подписанная ссылка на аудиопоток.
- `https://api.k1ttyf.xyz/audio?v=...&sig=...` — отдаёт и кэширует MP3. Поддерживает `Range` / `206 Partial Content` для перемотки к текущему таймкоду и проверяет HMAC-подпись, чтобы поток не дёргали со стороны.
- `https://api.k1ttyf.xyz/avatar` — отдаёт и кэширует аватарку из Telegram для ника из секрета `TELEGRAM_USERNAME`. Если аватарки нет, возвращает `404`.

## Как работает синхронизация

Кэш `/now-playing` живёт до `5` секунд, а в конце трека сам урезается под оставшееся время. Фронтенд опрашивает его раз в `8` секунд (или сразу, когда песня доиграет). Как только приходит новый `audioUrl`, `<audio>` меняет `src`, вызывает `.load()`, обрывает старый MP3 и начинает грузить новый. Если быстро пролистать несколько треков подряд, старые рендеры карточки отменяются, так что отрисуется и заиграет только последний.

После загрузки метаданных аудио перематывается на актуальную позицию Spotify (`Date.now() - startMs`, с поправкой на время скачивания). Если перемотать трек в Spotify больше чем на ~3.5 сек., плеер и полоса прогресса на сайте подтянутся сами.

Если поставить Spotify на паузу, плеер на сайте тоже встанет на паузу. Уже загруженный MP3 при этом не сбрасывается, поэтому после снятия с паузы трек сразу пойдёт с того же места. При желании посетитель может сам нажать паузу или поменять громкость кнопками плеера.

Связка `ISRC → YouTube Music ID` и готовые MP3 лежат в `caches.default` 7 дней. Параллельные запросы к одному и тому же треку склеиваются, чтобы не создавать лишние задачи в YT-DLP. Если переключить трек до завершения скачивания (или если задача превысила лимит ожидания / клиент оборвал соединение с уже неактуальным треком), воркер вызывает `POST /api/v1/cancel`, чтобы снять задачу с очереди и остановить подпроцесс `yt-dlp`.

## Бэкенд YT-DLP API (`k1ttyf/yt-dlp-api`)

Для извлечения и скачивания MP3 воркер использует self-hosted сервис [**k1ttyf/yt-dlp-api**](https://github.com/k1ttyf/yt-dlp-api) (FastAPI + `yt-dlp` + `bgutil-ytdlp-pot-provider` для PO-токенов на серверных IP).

Задействованные эндпоинты (с заголовком `X-API-Key`):
- `POST /api/v1/download` (`extract_audio: true`, `audio_format: "mp3"`) — постановка задачи в очередь (или переиспользование активной/закэшированной загрузки на диске).
- `GET /api/v1/jobs/{job_id}` и `GET /api/v1/jobs/{job_id}/file` — опрос статуса и загрузка готового MP3.
- `POST /api/v1/cancel` (`{"job_id": "..."}`) — отмена задачи в очереди или остановка запущенного процесса `yt-dlp` при смене трека или таймауте.

Быстрый запуск на VPS через Docker Compose:

```sh
git clone https://github.com/k1ttyf/yt-dlp-api.git
cd yt-dlp-api
mkdir -p downloads cookies logs

cat > .env << 'EOF'
API_KEY=["ваш-секретный-ключ"]
ALLOW_DEGRADED_START=true
EOF

# Положите экспортированные куки YouTube в ./cookies/youtube.txt
# (инструкция по экспорту через SSH SOCKS5 туннель есть в README репозитория yt-dlp-api)
sudo chown -R 1000:1000 ./cookies ./downloads ./logs

docker compose up -d --build
```

После запуска укажите адрес сервиса с префиксом `/api/v1` в секрете `YTDLP_API_URL` (например, `https://ytdlp.example.com/api/v1` или напрямую `http://IP:8000/api/v1` — для прямых `IP:PORT` воркер сам переключится на `cloudflare:sockets`), а ключ из `API_KEY` — в `YTDLP_API_KEY`.

## Секреты воркера

| Секрет | Назначение |
| --- | --- |
| `SPOTIFY_CLIENT_ID` | Client ID приложения Spotify |
| `SPOTIFY_CLIENT_SECRET` | Client Secret приложения Spotify |
| `SPOTIFY_REFRESH_TOKEN` | Refresh token со scope `user-read-currently-playing` |
| `FEATUREFM_COOKIE` | Значение заголовка `Cookie` от `console-api.feature.fm` (`production.connect.sid=...; f_user=...;`) |
| `YTDLP_API_URL` | Базовый URL сервиса [k1ttyf/yt-dlp-api](https://github.com/k1ttyf/yt-dlp-api) с `/api/v1`: подойдут и `https://.../api/v1`, и прямой `http://IP:PORT/api/v1` через `cloudflare:sockets` |
| `YTDLP_API_KEY` | Ключ для заголовка `X-API-Key` вашего инстанса `yt-dlp-api` |
| `TELEGRAM_USERNAME` | Ник в Telegram для `/avatar` (например, `k1ttyf`) |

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
npx wrangler secret put FEATUREFM_COOKIE
npx wrangler secret put YTDLP_API_URL
npx wrangler secret put YTDLP_API_KEY
npx wrangler secret put TELEGRAM_USERNAME
npx wrangler deploy
```

`deploy` сам создаст `api.k1ttyf.xyz` (сертификат выпускается пару минут). Если потом поменять секреты через `npx wrangler secret put`, передеплоивать воркер не нужно.

## Локально

Создайте `worker/.dev.vars`:

```ini
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
SPOTIFY_REFRESH_TOKEN=...
FEATUREFM_COOKIE=production.connect.sid=...; f_user=...;
YTDLP_API_URL=https://...
YTDLP_API_KEY=...
TELEGRAM_USERNAME=k1ttyf
```

Запустите `npx wrangler dev` (поднимется на порту `8787`). Чтобы сайт брал данные локально, поменяйте `ENDPOINT` в `assets/js/lastfm.js`.

## Логи и диагностика

В `wrangler.toml` включён `[observability]`, так что ошибки пишутся автоматически, без секретов, кук и токенов. Если Feature.FM или YT-DLP не смогли найти или отдать аудио, карточка «Listening now» всё равно будет работать, а причина уйдёт в лог.

### Где смотреть логи

- В панели Cloudflare (история): **Cloudflare Dashboard → Workers & Pages → k1ttyf-lastfm → Logs**.
- В терминале (в реальном времени):
  ```sh
  cd worker
  npx wrangler tail
  ```
  Только ошибки:
  ```sh
  npx wrangler tail --search "error"
  ```

### Частые ошибки

- `missing env: ...` — не хватает одного из секретов в `npx wrangler secret put` (или в `.dev.vars`, если запускаете локально).
- `spotify token 400: invalid_grant - ...` — неверный или отозванный `SPOTIFY_REFRESH_TOKEN`.
- `spotify token 401: invalid_client - ...` — неверная пара `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET`.
- `spotify currently-playing 403: Insufficient client scope` — токен выпустили без scope `user-read-currently-playing`.
- `spotify currently-playing 403: Check settings on developer.spotify.com/dashboard...` — приложение Spotify в Development Mode, а ваш аккаунт не добавлен в **User Management**.
- `feature.fm 401` / `feature.fm 403` — протухла сессия `FEATUREFM_COOKIE`, обновите её через `npx wrangler secret put FEATUREFM_COOKIE`.
- `feature.fm: youtubemusic not found for isrc=...` — Feature.FM не нашёл этот ISRC на YouTube Music (результат кэшируется на 10 минут).
- `ytdlp /download ...` / `ytdlp job failed: ...` / `ytdlp job timeout` — что-то упало или зависло на стороне вашего YT-DLP API.
- `telegram profile ...` / `telegram cdn ...` — не удалось получить профиль Telegram или скачать аватарку с CDN.

### Другие проблемы

- `api.k1ttyf.xyz` не открывается после первого деплоя: подождите пару минут, пока выпустится SSL-сертификат. Если в DNS уже лежала старая запись `api`, удалите её и задеплойте снова.
- В браузере ошибка CORS: сайт открыт с домена, которого нет в `ALLOWED_ORIGINS` в `src/index.js`.
