const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const NOW_PLAYING_URL = 'https://api.spotify.com/v1/me/player/currently-playing';
const TOKEN_CACHE_URL = 'https://cache.internal/spotify-token';
const NOW_CACHE_URL = 'https://cache.internal/now-playing';
const NOW_TTL = 15;

const ALLOWED_ORIGINS = [/^https:\/\/(www\.)?k1ttyf\.xyz$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const corsHeaders = (origin) => {
  const ok = origin && ALLOWED_ORIGINS.some((re) => re.test(origin));
  return ok ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
};

const json = (data, origin, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status >= 400 ? 'no-store' : `public, max-age=${NOW_TTL}`,
      ...corsHeaders(origin),
    },
  });

const getAccessToken = async (env, ctx, forceRefresh = false) => {
  const missing = ['SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'SPOTIFY_REFRESH_TOKEN']
    .filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`missing env: ${missing.join(', ')}`);
  }
  const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN } = env;

  const cache = caches.default;
  const key = new Request(TOKEN_CACHE_URL);
  if (forceRefresh) {
    await cache.delete(key);
  } else {
    const hit = await cache.match(key);
    if (hit) return hit.text();
  }

  const basic = btoa(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: SPOTIFY_REFRESH_TOKEN,
  });

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  if (!res.ok) {
    let detail = '';
    try {
      const err = await res.json();
      const parts = [err?.error, err?.error_description].filter((v) => typeof v === 'string' && v);
      if (parts.length) detail = `: ${parts.join(' - ')}`;
    } catch {}
    throw new Error(`spotify token ${res.status}${detail}`);
  }

  const data = await res.json();
  if (!data?.access_token) {
    throw new Error('spotify token response missing access_token');
  }

  const ttl = Math.max(0, (Number(data.expires_in) || 3600) - 60);
  if (ttl > 0) {
    ctx.waitUntil(cache.put(key, new Response(data.access_token, {
      headers: { 'Cache-Control': `public, max-age=${ttl}` },
    })));
  }

  return data.access_token;
};

const fetchCurrentlyPlaying = (token) =>
  fetch(NOW_PLAYING_URL, {
    headers: { Authorization: `Bearer ${token}` },
  });

const buildNowPlaying = async (env, ctx) => {
  let token = await getAccessToken(env, ctx);
  let res = await fetchCurrentlyPlaying(token);

  if (res.status === 401) {
    token = await getAccessToken(env, ctx, true);
    res = await fetchCurrentlyPlaying(token);
  }

  if (res.status === 204) return { playing: false };
  if (!res.ok) {
    let detail = '';
    try {
      const text = (await res.text()).slice(0, 200).trim();
      if (text) {
        try {
          const msg = JSON.parse(text)?.error?.message;
          detail = `: ${typeof msg === 'string' ? msg : text}`;
        } catch {
          detail = `: ${text}`;
        }
      }
    } catch {}
    throw new Error(`spotify currently-playing ${res.status}${detail}`);
  }

  const data = await res.json();
  if (!data?.is_playing || !data?.item || data.item.type !== 'track') {
    return { playing: false };
  }

  const track = data.item;
  return {
    playing: true,
    name: track.name,
    artist: (track.artists || []).map((a) => a.name).join(', '),
    album: track.album?.name || '',
    url: track.external_urls?.spotify || '',
    image: track.album?.images?.[0]?.url || '',
    durationMs: track.duration_ms || 0,
    startMs: Date.now() - (data.progress_ms || 0),
  };
};

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(origin), 'Access-Control-Allow-Methods': 'GET' },
      });
    }
    if (request.method !== 'GET' || pathname !== '/lastfm/now-playing') {
      return json({ error: 'not found' }, origin, 404);
    }

    const cache = caches.default;
    const key = new Request(NOW_CACHE_URL);
    const hit = await cache.match(key);
    if (hit) return json(await hit.json(), origin);

    try {
      const payload = await buildNowPlaying(env, ctx);
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(payload), {
        headers: { 'Cache-Control': `public, max-age=${NOW_TTL}` },
      })));
      return json(payload, origin);
    } catch (e) {
      console.error('now-playing error:', e);
      return json({ error: 'upstream' }, origin, 502);
    }
  },
};
