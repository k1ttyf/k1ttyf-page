import { connect } from 'cloudflare:sockets';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const NOW_PLAYING_URL = 'https://api.spotify.com/v1/me/player/currently-playing';
const FEATUREFM_URL = 'https://console-api.feature.fm/smartlink-resolver/';
const TELEGRAM_BASE_URL = 'https://t.me/';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TOKEN_CACHE_URL = 'https://cache.internal/spotify-token';
const NOW_CACHE_URL = 'https://cache.internal/now-playing-v2';
const ACTIVE_VIDEO_CACHE_URL = 'https://cache.internal/active-video-v1';
const FFM_CACHE_PREFIX = 'https://cache.internal/ffm-video/';
const JOB_CACHE_PREFIX = 'https://cache.internal/ytdlp-job-v2/';
const AUDIO_CACHE_PREFIX = 'https://cache.internal/audio-mp3-v2/';
const AVATAR_CACHE_PREFIX = 'https://cache.internal/tg-avatar-v1/';

const NOW_TTL = 5;
const RESOLVE_TTL = 604800;
const RESOLVE_MISS_TTL = 600;
const AUDIO_TTL = 604800;
const AVATAR_TTL = 1800;
const AVATAR_MISS_TTL = 300;
const JOB_TTL = 120;
const YTDLP_POLL_MS = 1000;
const YTDLP_MAX_POLLS = 45;
const MAX_BUFFER_BYTES = 40 * 1024 * 1024;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

const ALLOWED_ORIGINS = [/^https:\/\/(www\.)?k1ttyf\.xyz$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const YT_URL_ID_RE = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|v\/|shorts\/)|youtu\.be\/|[?&]v=)([a-zA-Z0-9_-]{11})/;
const YT_RAW_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const ISRC_RE = /^[A-Z0-9-]{8,20}$/i;
const TG_USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/;

const inflightAudio = new Map();
const inflightAvatar = new Map();
const audioSubscribers = new Map();
const cancelledVideos = new Set();
let hmacKeyCache = null;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const corsHeaders = (origin) => {
  const ok = origin && ALLOWED_ORIGINS.some((re) => re.test(origin));
  return ok ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
};

const json = (data, origin, status = 200, ttl = NOW_TTL) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status >= 400 ? 'no-store' : `public, max-age=${ttl}`,
      ...corsHeaders(origin),
    },
  });

const signVideoId = async (secret, videoId) => {
  if (!hmacKeyCache || hmacKeyCache.secret !== secret) {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    hmacKeyCache = { secret, key };
  }
  const mac = await crypto.subtle.sign('HMAC', hmacKeyCache.key, new TextEncoder().encode(videoId));
  return Array.from(new Uint8Array(mac).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
};

const timingSafeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const readSafeErrorText = async (res) => {
  try {
    const text = (await res.text()).slice(0, 200).trim();
    if (!text) return '';
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.detail?.message
        || (typeof parsed?.detail === 'string' ? parsed.detail : '')
        || parsed?.error?.message
        || (typeof parsed?.error === 'string' ? parsed.error : '')
        || (typeof parsed?.message === 'string' ? parsed.message : '');
      return msg ? `: ${String(msg).slice(0, 200)}` : `: ${text}`;
    } catch {
      return `: ${text}`;
    }
  } catch {
    return '';
  }
};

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

const extractVideoIdFromItem = (item) => {
  if (!item || typeof item !== 'object') return null;
  const urls = [
    item.webUrl,
    item.mobileUrl,
    ...(Array.isArray(item.locations) ? item.locations.map((l) => l?.webUrl) : []),
  ];
  for (const u of urls) {
    if (typeof u === 'string') {
      const m = u.match(YT_URL_ID_RE);
      if (m) return m[1];
    }
  }
  if (typeof item.trackId === 'string' && YT_RAW_ID_RE.test(item.trackId)) {
    return item.trackId;
  }
  return null;
};

const resolveVideoIdByIsrc = async (env, ctx, isrc) => {
  if (!isrc || !ISRC_RE.test(isrc)) return null;

  const cache = caches.default;
  const cacheKey = new Request(FFM_CACHE_PREFIX + encodeURIComponent(isrc.toUpperCase()));
  const hit = await cache.match(cacheKey);
  if (hit) {
    const val = await hit.text();
    return val === 'NONE' ? null : val;
  }

  const cookie = String(env.FEATUREFM_COOKIE || '').replace(/^cookie:\s*/i, '').trim();
  if (!cookie) throw new Error('missing env: FEATUREFM_COOKIE');

  const url = `${FEATUREFM_URL}?q=${encodeURIComponent('isrc:' + isrc)}`;
  const res = await fetch(url, {
    headers: {
      Cookie: cookie,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
  });

  if (!res.ok) {
    throw new Error(`feature.fm ${res.status}${await readSafeErrorText(res)}`);
  }

  const raw = await res.json();
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw?.results) ? raw.results : []));

  const ytm = list.find((x) => String(x?.id || '').toLowerCase() === 'youtubemusic');
  const yt = list.find((x) => String(x?.id || '').toLowerCase() === 'youtube');
  const videoId = extractVideoIdFromItem(ytm) || extractVideoIdFromItem(yt);

  if (!videoId) {
    console.warn(`feature.fm: youtubemusic not found for isrc=${isrc}`);
    ctx.waitUntil(cache.put(cacheKey, new Response('NONE', {
      headers: { 'Cache-Control': `public, max-age=${RESOLVE_MISS_TTL}` },
    })));
    return null;
  }

  ctx.waitUntil(cache.put(cacheKey, new Response(videoId, {
    headers: { 'Cache-Control': `public, max-age=${RESOLVE_TTL}` },
  })));
  return videoId;
};

const findDoubleCrlf = (buf, from = 0) => {
  for (let i = Math.max(0, from); i + 3 < buf.byteLength; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
};

const decodeChunked = (buf) => {
  const parts = [];
  let total = 0;
  let pos = 0;
  const len = buf.byteLength;

  while (pos < len) {
    let lineEnd = -1;
    for (let i = pos; i + 1 < len; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10) {
        lineEnd = i;
        break;
      }
    }
    if (lineEnd === -1) break;

    let sizeStr = '';
    for (let i = pos; i < lineEnd; i++) {
      if (buf[i] === 59) break;
      sizeStr += String.fromCharCode(buf[i]);
    }
    const chunkSize = parseInt(sizeStr.trim(), 16);
    if (Number.isNaN(chunkSize) || chunkSize < 0) {
      throw new Error('invalid chunked response from ytdlp');
    }
    pos = lineEnd + 2;
    if (chunkSize === 0) break;
    const end = Math.min(pos + chunkSize, len);
    const slice = buf.subarray(pos, end);
    parts.push(slice);
    total += slice.byteLength;
    pos = end + 2;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out.buffer;
};

const socketHttpFetch = async (urlStr, method, headersObj, bodyStr, redirectsLeft = 3) => {
  const target = new URL(urlStr);
  const isHttps = target.protocol === 'https:';
  const port = Number(target.port) || (isHttps ? 443 : 80);
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const reqPath = (target.pathname || '/') + target.search;
  const bodyBytes = bodyStr !== undefined ? new TextEncoder().encode(bodyStr) : null;

  const lines = [
    `${method} ${reqPath} HTTP/1.1`,
    `Host: ${target.host}`,
    'Accept: */*',
    'Connection: close',
  ];
  for (const [k, v] of Object.entries(headersObj || {})) {
    if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
  }
  if (bodyBytes) {
    lines.push(`Content-Length: ${bodyBytes.byteLength}`);
  }
  lines.push('', '');

  const socket = connect(
    { hostname, port },
    { secureTransport: isHttps ? 'on' : 'off', allowHalfOpen: false },
  );

  try {
    const writer = socket.writable.getWriter();
    const headBytes = new TextEncoder().encode(lines.join('\r\n'));
    if (bodyBytes) {
      const packet = new Uint8Array(headBytes.byteLength + bodyBytes.byteLength);
      packet.set(headBytes, 0);
      packet.set(bodyBytes, headBytes.byteLength);
      await writer.write(packet);
    } else {
      await writer.write(headBytes);
    }
    writer.releaseLock();

    const reader = socket.readable.getReader();
    let headBuf = new Uint8Array(0);
    let headerEnd = -1;

    while (headerEnd === -1) {
      const { done, value } = await reader.read();
      if (done) throw new Error('ytdlp socket closed before HTTP headers');
      if (!value || !value.byteLength) continue;
      const prevLen = headBuf.byteLength;
      const next = new Uint8Array(prevLen + value.byteLength);
      next.set(headBuf, 0);
      next.set(value, prevLen);
      headBuf = next;
      headerEnd = findDoubleCrlf(headBuf, prevLen - 3);
      if (headerEnd === -1 && headBuf.byteLength > 32768) {
        throw new Error('ytdlp HTTP headers too large');
      }
    }

    const headerText = new TextDecoder('latin1').decode(headBuf.subarray(0, headerEnd));
    const headerLines = headerText.split('\r\n');
    const statusMatch = headerLines[0].match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/);
    if (!statusMatch) throw new Error(`ytdlp invalid HTTP status line: ${headerLines[0].slice(0, 80)}`);
    const status = parseInt(statusMatch[1], 10);

    const resHeaders = new Headers();
    for (let i = 1; i < headerLines.length; i++) {
      const idx = headerLines[i].indexOf(':');
      if (idx > 0) {
        const k = headerLines[i].slice(0, idx).trim();
        const v = headerLines[i].slice(idx + 1).trim();
        try { resHeaders.append(k, v); } catch {}
      }
    }

    if ([301, 302, 303, 307, 308].includes(status) && redirectsLeft > 0) {
      const loc = resHeaders.get('Location');
      if (loc) {
        reader.releaseLock();
        try { await socket.close(); } catch {}
        const nextUrl = new URL(loc, urlStr).toString();
        const nextMethod = status === 303 ? 'GET' : method;
        return socketHttpFetch(nextUrl, nextMethod, headersObj, status === 303 ? undefined : bodyStr, redirectsLeft - 1);
      }
    }

    const isChunked = (resHeaders.get('Transfer-Encoding') || '').toLowerCase().includes('chunked');
    const clHeader = resHeaders.get('Content-Length');
    const expectedLen = !isChunked && clHeader !== null ? parseInt(clHeader, 10) : null;

    const bodyChunks = [];
    let received = 0;
    if (headBuf.byteLength > headerEnd + 4) {
      const rem = headBuf.subarray(headerEnd + 4);
      bodyChunks.push(rem);
      received += rem.byteLength;
    }

    if (method !== 'HEAD' && status !== 204 && (expectedLen === null || received < expectedLen)) {
      while (expectedLen === null || received < expectedLen) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          bodyChunks.push(value);
          received += value.byteLength;
          if (received > MAX_BUFFER_BYTES) {
            throw new Error(`ytdlp response exceeds ${MAX_BUFFER_BYTES} bytes`);
          }
        }
      }
    }

    reader.releaseLock();
    try { await socket.close(); } catch {}

    const totalLen = expectedLen !== null ? Math.min(received, expectedLen) : received;
    const merged = new Uint8Array(totalLen);
    let off = 0;
    for (const c of bodyChunks) {
      const take = Math.min(c.byteLength, totalLen - off);
      if (take <= 0) break;
      merged.set(take === c.byteLength ? c : c.subarray(0, take), off);
      off += take;
    }

    let finalBody = merged.buffer;
    if (isChunked) {
      finalBody = decodeChunked(merged);
      resHeaders.delete('Transfer-Encoding');
      resHeaders.set('Content-Length', String(finalBody.byteLength));
    }

    return new Response(status === 204 || status === 304 || method === 'HEAD' ? null : finalBody, {
      status,
      headers: resHeaders,
    });
  } catch (e) {
    try { await socket.close(); } catch {}
    throw e;
  }
};

const needsRawSocket = (urlObj) => {
  const isHttps = urlObj.protocol === 'https:';
  const port = Number(urlObj.port) || (isHttps ? 443 : 80);
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(urlObj.hostname) || urlObj.hostname.startsWith('[');
  const isCustomPort = (isHttps && port !== 443) || (!isHttps && port !== 80);
  return isIp || isCustomPort;
};

const ytdlpFetch = async (env, method, path, body) => {
  const baseUrl = String(env.YTDLP_API_URL || '').replace(/\/+$/, '');
  const fullUrl = `${baseUrl}${path}`;
  const headers = { 'X-API-Key': env.YTDLP_API_KEY };
  let bodyStr;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(body);
  }

  if (needsRawSocket(new URL(fullUrl))) {
    return socketHttpFetch(fullUrl, method, headers, bodyStr);
  }

  const init = { method, headers };
  if (bodyStr !== undefined) init.body = bodyStr;
  return fetch(fullUrl, init);
};

const createYtdlpJob = async (env, videoId) => {
  const res = await ytdlpFetch(env, 'POST', '/download', {
    url: `https://www.youtube.com/watch?v=${videoId}`,
    extract_audio: true,
    audio_format: 'mp3',
  });
  if (!res.ok) {
    throw new Error(`ytdlp /download ${res.status}${await readSafeErrorText(res)}`);
  }
  const data = await res.json();
  if (data?.detail?.message) throw new Error(`ytdlp /download: ${data.detail.message}`);
  if (!data?.job_id) throw new Error('ytdlp /download: missing job_id');
  return String(data.job_id);
};

const cancelYtdlpJob = async (env, jobId) => {
  if (!jobId) return;
  try {
    const res = await ytdlpFetch(env, 'POST', '/cancel', { job_id: jobId });
    if (!res.ok && res.status !== 404 && res.status !== 409) {
      console.warn(`ytdlp /cancel ${res.status}${await readSafeErrorText(res)}`);
    }
  } catch (e) {
    console.warn('ytdlp /cancel error:', e);
  }
};

const cancelPendingVideoJob = async (env, videoId) => {
  if (!videoId || !env.YTDLP_API_URL || !env.YTDLP_API_KEY) return;
  cancelledVideos.add(videoId);
  const cache = caches.default;
  const audioHit = await cache.match(new Request(AUDIO_CACHE_PREFIX + videoId));
  if (audioHit) return;

  const jobKey = new Request(JOB_CACHE_PREFIX + videoId);
  const jobHit = await cache.match(jobKey);
  if (!jobHit) return;

  const jobId = (await jobHit.text()).trim();
  await cache.delete(jobKey);
  if (jobId) {
    await cancelYtdlpJob(env, jobId);
  }
};

const syncActiveVideoDownload = async (env, nextVideoId) => {
  const cache = caches.default;
  const activeKey = new Request(ACTIVE_VIDEO_CACHE_URL);
  const prevHit = await cache.match(activeKey);
  const prevVideoId = prevHit ? (await prevHit.text()).trim() : '';

  if (nextVideoId) {
    cancelledVideos.delete(nextVideoId);
    if (prevVideoId !== nextVideoId) {
      await cache.put(activeKey, new Response(nextVideoId, {
        headers: { 'Cache-Control': `public, max-age=${JOB_TTL}` },
      }));
    }
  } else if (prevVideoId) {
    await cache.delete(activeKey);
  }

  if (prevVideoId && prevVideoId !== nextVideoId) {
    await cancelPendingVideoJob(env, prevVideoId);
  }
};

const downloadAudioViaYtdlp = async (env, ctx, videoId) => {
  const missing = ['YTDLP_API_URL', 'YTDLP_API_KEY'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing env: ${missing.join(', ')}`);

  const cache = caches.default;
  const audioKey = new Request(AUDIO_CACHE_PREFIX + videoId);
  const cachedAudio = await cache.match(audioKey);
  if (cachedAudio) {
    return {
      buf: await cachedAudio.arrayBuffer(),
      contentType: cachedAudio.headers.get('Content-Type') || 'audio/mpeg',
    };
  }

  const jobKey = new Request(JOB_CACHE_PREFIX + videoId);
  const jobHit = await cache.match(jobKey);
  let jobId = jobHit ? (await jobHit.text()).trim() : '';

  if (!jobId) {
    if (cancelledVideos.has(videoId)) {
      throw new Error(`ytdlp job cancelled before start for video=${videoId}`);
    }
    jobId = await createYtdlpJob(env, videoId);
    if (cancelledVideos.has(videoId)) {
      ctx.waitUntil(cancelYtdlpJob(env, jobId));
      throw new Error(`ytdlp job cancelled for video=${videoId}`);
    }
    await cache.put(jobKey, new Response(jobId, {
      headers: { 'Cache-Control': `public, max-age=${JOB_TTL}` },
    }));
  }

  let completed = false;
  for (let i = 0; i < YTDLP_MAX_POLLS; i++) {
    if (cancelledVideos.has(videoId)) {
      ctx.waitUntil(Promise.all([
        cache.delete(jobKey),
        cancelYtdlpJob(env, jobId),
      ]));
      throw new Error(`ytdlp job cancelled for video=${videoId}`);
    }

    const statusRes = await ytdlpFetch(env, 'GET', `/jobs/${encodeURIComponent(jobId)}`);
    if (statusRes.status === 404 && jobHit && i === 0) {
      await cache.delete(jobKey);
      if (cancelledVideos.has(videoId)) {
        throw new Error(`ytdlp job cancelled for video=${videoId}`);
      }
      jobId = await createYtdlpJob(env, videoId);
      await cache.put(jobKey, new Response(jobId, {
        headers: { 'Cache-Control': `public, max-age=${JOB_TTL}` },
      }));
      continue;
    }
    if (!statusRes.ok) {
      throw new Error(`ytdlp /jobs ${statusRes.status}${await readSafeErrorText(statusRes)}`);
    }

    const job = await statusRes.json();
    if (job?.detail?.message) {
      await cache.delete(jobKey);
      throw new Error(`ytdlp job error: ${job.detail.message}`);
    }

    const status = String(job?.status || '').toLowerCase();
    if (status === 'completed') {
      completed = true;
      break;
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      await cache.delete(jobKey);
      const reason = job?.error_message || job?.error || job?.message || status;
      throw new Error(`ytdlp job ${status}: ${String(reason).slice(0, 200)}`);
    }

    await wait(YTDLP_POLL_MS);
  }

  if (!completed) {
    ctx.waitUntil(Promise.all([
      cache.delete(jobKey),
      cancelYtdlpJob(env, jobId),
    ]));
    throw new Error(`ytdlp job timeout (${YTDLP_MAX_POLLS}s) for video=${videoId}`);
  }

  const fileRes = await ytdlpFetch(env, 'GET', `/jobs/${encodeURIComponent(jobId)}/file`);
  if (!fileRes.ok) {
    throw new Error(`ytdlp /file ${fileRes.status}${await readSafeErrorText(fileRes)}`);
  }

  const rawCt = (fileRes.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const contentType = rawCt.startsWith('audio/') ? rawCt : 'audio/mpeg';
  const contentLength = parseInt(fileRes.headers.get('Content-Length') || '0', 10);

  if (contentLength > MAX_BUFFER_BYTES) {
    ctx.waitUntil(cache.delete(jobKey));
    return { stream: fileRes.body, contentType, contentLength };
  }

  const buf = await fileRes.arrayBuffer();
  if (!buf.byteLength) {
    throw new Error('ytdlp /file returned empty body');
  }

  ctx.waitUntil(Promise.all([
    cache.put(audioKey, new Response(buf.slice(0), {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': `public, max-age=${AUDIO_TTL}`,
      },
    })),
    cache.delete(jobKey),
  ]));

  return { buf, contentType };
};

const getOrFetchAudio = (env, ctx, videoId) => {
  const existing = inflightAudio.get(videoId);
  if (existing) return existing;

  const promise = downloadAudioViaYtdlp(env, ctx, videoId).finally(() => {
    inflightAudio.delete(videoId);
  });
  inflightAudio.set(videoId, promise);
  return promise;
};

const serveAudioBuffer = (buf, contentType, request, origin) => {
  const total = buf.byteLength;
  const isHead = request.method === 'HEAD';
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
    ...corsHeaders(origin),
  };

  const range = request.headers.get('Range');
  if (!range || !range.startsWith('bytes=') || total === 0) {
    return new Response(isHead ? null : buf, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(total) },
    });
  }

  const [startStr, endStr] = range.slice(6).split(',')[0].trim().split('-');
  let start;
  let end;
  if (startStr === '') {
    const suffix = parseInt(endStr, 10);
    if (!suffix || suffix <= 0) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
      });
    }
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = parseInt(startStr, 10);
    end = endStr ? Math.min(parseInt(endStr, 10), total - 1) : total - 1;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
    });
  }

  const length = end - start + 1;
  return new Response(isHead ? null : buf.slice(start, end + 1), {
    status: 206,
    headers: {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(length),
    },
  });
};

const resolveAudioUrl = async (env, ctx, isrc, requestUrl) => {
  if (!isrc) return { audioUrl: '', videoId: '' };
  const missing = ['FEATUREFM_COOKIE', 'YTDLP_API_URL', 'YTDLP_API_KEY'].filter((k) => !env[k]);
  if (missing.length) {
    console.error(`audio resolve error: missing env: ${missing.join(', ')}`);
    return { audioUrl: '', videoId: '' };
  }

  try {
    const videoId = await resolveVideoIdByIsrc(env, ctx, isrc);
    if (!videoId) return { audioUrl: '', videoId: '' };

    cancelledVideos.delete(videoId);

    const sig = await signVideoId(env.YTDLP_API_KEY, videoId);
    const endpoint = new URL('/audio', requestUrl);
    endpoint.searchParams.set('v', videoId);
    endpoint.searchParams.set('sig', sig);

    ctx.waitUntil(
      getOrFetchAudio(env, ctx, videoId).catch((e) => {
        if (!String(e?.message || '').includes('ytdlp job cancelled')) {
          console.error('audio prewarm error:', e);
        }
      }),
    );

    return { audioUrl: endpoint.toString(), videoId };
  } catch (e) {
    console.error('audio resolve error:', e);
    return { audioUrl: '', videoId: '' };
  }
};

const buildNowPlaying = async (env, ctx, requestUrl) => {
  let token = await getAccessToken(env, ctx);
  let res = await fetchCurrentlyPlaying(token);

  if (res.status === 401) {
    token = await getAccessToken(env, ctx, true);
    res = await fetchCurrentlyPlaying(token);
  }

  if (res.status === 204) {
    ctx.waitUntil(syncActiveVideoDownload(env, '').catch(() => {}));
    return { playing: false };
  }
  if (!res.ok) {
    throw new Error(`spotify currently-playing ${res.status}${await readSafeErrorText(res)}`);
  }

  const data = await res.json();
  if (!data?.is_playing || !data?.item || data.item.type !== 'track') {
    ctx.waitUntil(syncActiveVideoDownload(env, '').catch(() => {}));
    return { playing: false };
  }

  const track = data.item;
  const isrc = track.external_ids?.isrc || '';
  const { audioUrl, videoId } = await resolveAudioUrl(env, ctx, isrc, requestUrl);
  ctx.waitUntil(syncActiveVideoDownload(env, videoId).catch(() => {}));

  return {
    playing: true,
    name: track.name,
    artist: (track.artists || []).map((a) => a.name).join(', '),
    album: track.album?.name || '',
    url: track.external_urls?.spotify || '',
    image: track.album?.images?.[0]?.url || '',
    durationMs: track.duration_ms || 0,
    startMs: Date.now() - (data.progress_ms || 0),
    isrc,
    audioUrl,
  };
};

const handleAudio = async (request, env, ctx, origin, url) => {
  const videoId = url.searchParams.get('v') || '';
  const sig = url.searchParams.get('sig') || '';

  if (!YT_RAW_ID_RE.test(videoId) || !sig || !env.YTDLP_API_KEY) {
    return json({ error: 'forbidden' }, origin, 403);
  }

  const expectedSig = await signVideoId(env.YTDLP_API_KEY, videoId);
  if (!timingSafeEqual(sig, expectedSig)) {
    return json({ error: 'forbidden' }, origin, 403);
  }

  cancelledVideos.delete(videoId);

  let aborted = false;
  audioSubscribers.set(videoId, (audioSubscribers.get(videoId) || 0) + 1);

  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    const remaining = (audioSubscribers.get(videoId) || 1) - 1;
    if (remaining <= 0) {
      audioSubscribers.delete(videoId);
      ctx.waitUntil((async () => {
        const activeHit = await caches.default.match(new Request(ACTIVE_VIDEO_CACHE_URL));
        const activeId = activeHit ? (await activeHit.text()).trim() : '';
        if (activeId !== videoId) {
          await cancelPendingVideoJob(env, videoId);
        }
      })());
    } else {
      audioSubscribers.set(videoId, remaining);
    }
  };
  if (request.signal) {
    if (request.signal.aborted) {
      onAbort();
      return new Response(null, { status: 499, headers: corsHeaders(origin) });
    }
    request.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const audio = await getOrFetchAudio(env, ctx, videoId);
    if (audio.stream) {
      const headers = {
        'Content-Type': audio.contentType,
        'Cache-Control': 'no-store',
        ...corsHeaders(origin),
      };
      if (audio.contentLength) headers['Content-Length'] = String(audio.contentLength);
      return new Response(request.method === 'HEAD' ? null : audio.stream, { status: 200, headers });
    }
    return serveAudioBuffer(audio.buf, audio.contentType, request, origin);
  } catch (e) {
    if (aborted || String(e?.message || '').includes('ytdlp job cancelled')) {
      return new Response(null, { status: 499, headers: corsHeaders(origin) });
    }
    console.error('audio stream error:', e);
    return json({ error: 'upstream' }, origin, 502);
  } finally {
    if (!aborted) {
      const remaining = (audioSubscribers.get(videoId) || 1) - 1;
      if (remaining <= 0) audioSubscribers.delete(videoId);
      else audioSubscribers.set(videoId, remaining);
    }
    if (request.signal) {
      request.signal.removeEventListener('abort', onAbort);
    }
  }
};

const decodeHtmlAttr = (str) =>
  str
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&#x0*26;/gi, '&')
    .replace(/&quot;/gi, '"');

const extractTelegramAvatarUrl = async (res, pageUrl) => {
  let rawSrc = null;
  const rewriter = new HTMLRewriter().on('.tgme_page_photo_image', {
    element(el) {
      if (rawSrc !== null) return;
      const src = el.getAttribute('src');
      if (src && src.trim()) {
        rawSrc = src.trim();
      }
    },
  });

  await rewriter.transform(res).arrayBuffer();
  if (!rawSrc) return null;

  const clean = decodeHtmlAttr(rawSrc).trim();
  if (!clean || clean.startsWith('data:')) return null;

  try {
    const resolved = new URL(clean, pageUrl);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
};

const fetchTelegramAvatarUrl = async (username) => {
  if (!username || !TG_USERNAME_RE.test(username)) return null;

  const pageUrl = `${TELEGRAM_BASE_URL}${encodeURIComponent(username)}`;
  const res = await fetch(pageUrl, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': USER_AGENT,
    },
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`telegram profile ${res.status}${await readSafeErrorText(res)}`);
  }

  try {
    const finalHost = new URL(res.url || pageUrl).hostname.toLowerCase();
    if (finalHost !== 't.me' && finalHost !== 'telegram.me' && !finalHost.endsWith('.t.me')) {
      return null;
    }
  } catch {}

  return extractTelegramAvatarUrl(res, res.url || pageUrl);
};

const cacheMissingAvatar = (ctx, cache, cacheKey) => {
  ctx.waitUntil(cache.put(cacheKey, new Response('NONE', {
    headers: {
      'Content-Type': 'text/plain',
      'Cache-Control': `public, max-age=${AVATAR_MISS_TTL}`,
    },
  })));
};

const fetchTelegramAvatar = async (ctx, username) => {
  const cache = caches.default;
  const cacheKey = new Request(AVATAR_CACHE_PREFIX + encodeURIComponent(username.toLowerCase()));
  const cached = await cache.match(cacheKey);
  if (cached) {
    const cachedCt = (cached.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!cachedCt.startsWith('image/')) return null;
    return {
      buf: await cached.arrayBuffer(),
      contentType: cachedCt,
    };
  }

  const avatarUrl = await fetchTelegramAvatarUrl(username);
  if (!avatarUrl) {
    cacheMissingAvatar(ctx, cache, cacheKey);
    return null;
  }

  const imgRes = await fetch(avatarUrl, {
    headers: {
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'User-Agent': USER_AGENT,
    },
  });

  if (imgRes.status === 404 || imgRes.status === 410) {
    cacheMissingAvatar(ctx, cache, cacheKey);
    return null;
  }
  if (!imgRes.ok) {
    throw new Error(`telegram cdn ${imgRes.status}`);
  }

  const rawCt = (imgRes.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!rawCt.startsWith('image/') || rawCt === 'image/svg+xml') {
    cacheMissingAvatar(ctx, cache, cacheKey);
    return null;
  }

  const cl = parseInt(imgRes.headers.get('Content-Length') || '0', 10);
  if (cl > MAX_AVATAR_BYTES) {
    throw new Error(`telegram avatar exceeds ${MAX_AVATAR_BYTES} bytes`);
  }

  const buf = await imgRes.arrayBuffer();
  if (!buf.byteLength) {
    cacheMissingAvatar(ctx, cache, cacheKey);
    return null;
  }
  if (buf.byteLength > MAX_AVATAR_BYTES) {
    throw new Error(`telegram avatar exceeds ${MAX_AVATAR_BYTES} bytes`);
  }

  ctx.waitUntil(cache.put(cacheKey, new Response(buf.slice(0), {
    headers: {
      'Content-Type': rawCt,
      'Cache-Control': `public, max-age=${AVATAR_TTL}`,
    },
  })));

  return { buf, contentType: rawCt };
};

const getOrFetchAvatar = (ctx, username) => {
  const key = username.toLowerCase();
  const existing = inflightAvatar.get(key);
  if (existing) return existing;

  const promise = fetchTelegramAvatar(ctx, key).finally(() => {
    inflightAvatar.delete(key);
  });
  inflightAvatar.set(key, promise);
  return promise;
};

const normalizeTelegramUsername = (raw) =>
  String(raw || '')
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//i, '')
    .replace(/^@/, '')
    .replace(/[/?#].*$/, '')
    .trim();

const handleAvatar = async (request, env, ctx, origin) => {
  try {
    const rawUsername = String(env.TELEGRAM_USERNAME || '').trim();
    if (!rawUsername) {
      throw new Error('missing env: TELEGRAM_USERNAME');
    }
    const username = normalizeTelegramUsername(rawUsername);
    if (!TG_USERNAME_RE.test(username)) {
      throw new Error('invalid TELEGRAM_USERNAME');
    }

    const avatar = await getOrFetchAvatar(ctx, username);
    if (!avatar) {
      return new Response(null, {
        status: 404,
        headers: {
          'Cache-Control': `public, max-age=${AVATAR_MISS_TTL}`,
          ...corsHeaders(origin),
        },
      });
    }

    const isHead = request.method === 'HEAD';
    return new Response(isHead ? null : avatar.buf, {
      status: 200,
      headers: {
        'Content-Type': avatar.contentType,
        'Content-Length': String(avatar.buf.byteLength),
        'Cache-Control': `public, max-age=${AVATAR_TTL}`,
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        ...corsHeaders(origin),
      },
    });
  } catch (e) {
    console.error('avatar error:', e);
    return json({ error: 'upstream' }, origin, 502);
  }
};

const computeNowTtl = (payload) => {
  if (!payload?.playing || !payload.durationMs || !payload.startMs) return NOW_TTL;
  const rem = Math.ceil((payload.durationMs - (Date.now() - payload.startMs)) / 1000);
  return Math.max(1, Math.min(NOW_TTL, rem));
};

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(origin),
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
        },
      });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/audio') {
      return handleAudio(request, env, ctx, origin, url);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/avatar') {
      return handleAvatar(request, env, ctx, origin);
    }

    if (request.method !== 'GET' || pathname !== '/now-playing') {
      return json({ error: 'not found' }, origin, 404);
    }

    const cache = caches.default;
    const key = new Request(NOW_CACHE_URL);
    const hit = await cache.match(key);
    if (hit) {
      const cached = await hit.json();
      return json(cached, origin, 200, computeNowTtl(cached));
    }

    try {
      const payload = await buildNowPlaying(env, ctx, request.url);
      const ttl = computeNowTtl(payload);

      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(payload), {
        headers: { 'Cache-Control': `public, max-age=${ttl}` },
      })));
      return json(payload, origin, 200, ttl);
    } catch (e) {
      console.error('now-playing error:', e);
      return json({ error: 'upstream' }, origin, 502);
    }
  },
};
