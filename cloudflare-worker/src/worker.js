// Aura Music — Cloudflare Worker Backend Proxy & Extractor Bridge
// Runs 100% serverless on Cloudflare Workers Free Tier (100,000 req/day, built-in HTTPS).
//
// Required Secrets / Environment Variables (configure in Cloudflare Dashboard -> Settings -> Variables and Secrets):
//   ALLOWED_ORIGIN         : e.g. "https://tunguyenhd.github.io" (or "*" while testing)
//   API_PIN                : Your personal access PIN (matches "Mã bảo vệ API Key / PIN" in Aura Music Settings)
//   UPSTREAM_MODE          : "cobalt" (default) | "rapidapi" | "custom"
//   UPSTREAM_API_URL       : Upstream extractor endpoint URL
//   UPSTREAM_API_KEY       : Upstream API key (optional for public/self-hosted endpoints)
//   UPSTREAM_RAPIDAPI_HOST : Only needed when UPSTREAM_MODE = "rapidapi" (e.g. "youtube-mp36.p.rapidapi.com")

const AUDIO_FORMATS = new Set(['mp3', 'm4a', 'webm', 'aac', 'flac', 'opus', 'ogg', 'wav']);
const VIDEO_QUALITIES = new Set(['360', '480', '720', '1080']);
const PROXY_TTL_SECONDS = 900; // Signed download links expire after 15 minutes

function buildCorsHeaders(request, env) {
  const configured = (env.ALLOWED_ORIGIN || '*').trim();
  const reqOrigin = request.headers.get('Origin') || '';
  let allowOrigin = configured;

  // Support comma-separated list of allowed origins (e.g. GitHub Pages + localhost)
  if (configured !== '*' && configured.includes(',')) {
    const list = configured.split(',').map((s) => s.trim()).filter(Boolean);
    allowOrigin = list.includes(reqOrigin) ? reqOrigin : list[0];
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, X-Track-Title, X-Track-Artist',
    'Vary': 'Origin'
  };
}

function jsonResp(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function sanitizeFilename(name, fallback = 'AuraMusic.mp3') {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || fallback;
}

function extractYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      return u.pathname.replace(/^\//, '').split('/')[0] || null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = /^\/(shorts|embed|live)\/([a-zA-Z0-9_-]{6,})/.exec(u.pathname);
      if (m) return m[2];
    }
  } catch {
    // Not a valid URL
  }
  return null;
}

function isBlockedHost(hostname) {
  const h = (hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

async function signProxyParams(src, name, exp, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const payload = `${src}\n${name}\n${exp}`;
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function makeSignedProxyUrl(origin, targetUrl, filename, env) {
  const exp = Math.floor(Date.now() / 1000) + PROXY_TTL_SECONDS;
  const secret = env.PROXY_SECRET || env.API_PIN || env.UPSTREAM_API_KEY || 'aura-worker-default-secret';
  const sig = await signProxyParams(targetUrl, filename, exp, secret);
  const proxy = new URL('/proxy', origin);
  proxy.searchParams.set('src', targetUrl);
  proxy.searchParams.set('name', filename);
  proxy.searchParams.set('exp', String(exp));
  proxy.searchParams.set('sig', sig);
  return proxy.toString();
}

// Adapter 1: Cobalt API (v10 standard format)
async function callCobaltUpstream({ url, format, quality, env }) {
  const isAudio = AUDIO_FORMATS.has(format);
  // Cobalt natively supports mp3, ogg, opus, wav (and best); map m4a/aac/flac/webm gracefully
  const cobaltAudioFmt = ['mp3', 'ogg', 'opus', 'wav'].includes(format) ? format : 'best';
  const payload = {
    url,
    downloadMode: isAudio ? 'audio' : 'auto',
    audioFormat: isAudio ? cobaltAudioFmt : 'mp3',
    audioBitrate: quality === '320' ? '320' : (quality === '256' ? '256' : '320'),
    videoQuality: VIDEO_QUALITIES.has(format) ? format : '720',
    filenameStyle: 'pretty'
  };

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };
  if (env.UPSTREAM_API_KEY) {
    headers.Authorization = env.UPSTREAM_API_KEY.startsWith('Bearer ') || env.UPSTREAM_API_KEY.startsWith('Api-Key ')
      ? env.UPSTREAM_API_KEY
      : `Api-Key ${env.UPSTREAM_API_KEY}`;
  }

  const resp = await fetch(env.UPSTREAM_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.status === 'error') {
    const code = data?.error?.code || data?.message || `HTTP ${resp.status}`;
    throw new Error(`Cobalt API lỗi: ${code}`);
  }

  let directUrl = data.url;
  let filename = data.filename || '';
  if (!directUrl && data.status === 'picker' && Array.isArray(data.picker) && data.picker[0]?.url) {
    directUrl = data.picker[0].url;
  }
  if (!directUrl) {
    throw new Error('Upstream không trả về link tải');
  }

  const ext = isAudio ? format : 'mp4';
  filename = sanitizeFilename(filename || `AuraMusic.${ext}`, `AuraMusic.${ext}`);
  return {
    directUrl,
    filename,
    title: filename.replace(/\.[^/.]+$/, ''),
    artist: ''
  };
}

// Adapter 2: RapidAPI (tuned for youtube-mp36 & compatible YouTube MP3/Media RapidAPI endpoints)
async function callRapidApiUpstream({ url, format, env }) {
  if (!env.UPSTREAM_API_KEY || !env.UPSTREAM_RAPIDAPI_HOST) {
    throw new Error('Thiếu UPSTREAM_API_KEY hoặc UPSTREAM_RAPIDAPI_HOST cho chế độ rapidapi');
  }

  const videoId = extractYouTubeId(url);
  if (!videoId) {
    throw new Error('Không nhận diện được YouTube Video ID từ đường dẫn');
  }

  const endpoint = new URL(env.UPSTREAM_API_URL);
  endpoint.searchParams.set('id', videoId);
  const isYoutubeMp36 = env.UPSTREAM_RAPIDAPI_HOST.toLowerCase().includes('youtube-mp36');
  if (!isYoutubeMp36 && !endpoint.searchParams.has('format')) {
    endpoint.searchParams.set('format', format);
  }

  const headers = {
    'X-RapidAPI-Key': env.UPSTREAM_API_KEY,
    'X-RapidAPI-Host': env.UPSTREAM_RAPIDAPI_HOST
  };

  // youtube-mp36 returns status:"processing" for a few seconds on fresh videos — poll cleanly up to 6 times
  let data = {};
  for (let attempt = 1; attempt <= 6; attempt++) {
    const resp = await fetch(endpoint.toString(), { method: 'GET', headers });
    data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(`RapidAPI lỗi (${resp.status}): ${data.msg || data.message || 'Yêu cầu thất bại'}`);
    }
    if (data.status === 'fail') {
      throw new Error(data.msg || data.message || 'RapidAPI không thể chuyển đổi video này');
    }
    const readyUrl = data.link || data.downloadUrl || data.download_url || data.url;
    if (readyUrl) {
      const ext = isYoutubeMp36 ? 'mp3' : (AUDIO_FORMATS.has(format) ? format : 'mp4');
      const title = (data.title || `AuraMusic-${videoId}`).trim();
      const artist = (data.author || data.artist || '').trim();
      const filename = sanitizeFilename(`${artist ? `${artist} - ` : ''}${title}.${ext}`, `AuraMusic.${ext}`);
      return { directUrl: readyUrl, filename, title, artist };
    }
    if (data.status === 'processing' && attempt < 6) {
      await new Promise((r) => setTimeout(r, 1800));
      continue;
    }
    break;
  }

  throw new Error(data.msg || data.message || 'RapidAPI đang xử lý quá lâu, vui lòng thử nhấn Tải lại sau vài giây');
}

// Adapter 3: Custom Backend (forwards Aura Music contract directly to your own endpoint)
async function callCustomUpstream({ url, format, quality, filenamePattern, env }) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, audio/*, application/octet-stream'
  };
  if (env.UPSTREAM_API_KEY) {
    headers.Authorization = env.UPSTREAM_API_KEY.startsWith('Bearer ')
      ? env.UPSTREAM_API_KEY
      : `Bearer ${env.UPSTREAM_API_KEY}`;
  }

  const resp = await fetch(env.UPSTREAM_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url, format, quality, filenamePattern })
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Upstream (${resp.status}): ${text.slice(0, 120) || 'Lỗi xử lý'}`);
  }

  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  if (!ctype.includes('application/json')) {
    return { binaryResponse: resp };
  }

  const data = await resp.json();
  const directUrl = data.downloadUrl || data.download_url || data.url;
  if (!directUrl) {
    throw new Error(data.error || 'Upstream không trả về downloadUrl');
  }

  const ext = AUDIO_FORMATS.has(format) ? format : 'mp4';
  const title = (data.title || '').trim();
  const artist = (data.artist || '').trim();
  const filename = sanitizeFilename(data.filename || `${title || 'AuraMusic'}.${ext}`, `AuraMusic.${ext}`);
  return { directUrl, filename, title, artist };
}

export default {
  async fetch(request, env) {
    const cors = buildCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    const mode = (env.UPSTREAM_MODE || 'cobalt').toLowerCase();

    // Health check endpoint (used by Aura Music "Kiểm tra" button)
    if ((request.method === 'GET' || request.method === 'HEAD') && (reqUrl.pathname === '/' || reqUrl.pathname === '/health' || reqUrl.pathname === '/api/download')) {
      return jsonResp({
        ok: true,
        service: 'aura-music-worker',
        mode,
        configured: Boolean(env.UPSTREAM_API_URL),
        pinProtected: Boolean(env.API_PIN)
      }, 200, cors);
    }

    // Signed download proxy endpoint: GET /proxy?src=...&name=...&exp=...&sig=...
    if (request.method === 'GET' && reqUrl.pathname === '/proxy') {
      const src = reqUrl.searchParams.get('src') || '';
      const name = sanitizeFilename(reqUrl.searchParams.get('name') || 'AuraMusic.mp3');
      const exp = Number(reqUrl.searchParams.get('exp') || 0);
      const sig = reqUrl.searchParams.get('sig') || '';

      if (!src || !sig || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
        return jsonResp({ error: 'Liên kết tải đã hết hạn hoặc không hợp lệ' }, 403, cors);
      }

      const secret = env.PROXY_SECRET || env.API_PIN || env.UPSTREAM_API_KEY || 'aura-worker-default-secret';
      const expected = await signProxyParams(src, name, exp, secret);
      if (sig !== expected) {
        return jsonResp({ error: 'Chữ ký tải tệp không hợp lệ' }, 403, cors);
      }

      let target;
      try {
        target = new URL(src);
        if (!['http:', 'https:'].includes(target.protocol) || isBlockedHost(target.hostname)) {
          return jsonResp({ error: 'Nguồn tải không được phép' }, 400, cors);
        }
      } catch {
        return jsonResp({ error: 'URL nguồn không hợp lệ' }, 400, cors);
      }

      const fetchHeaders = {};
      if (request.headers.get('Range')) {
        fetchHeaders.Range = request.headers.get('Range');
      }

      const upstream = await fetch(target.toString(), { headers: fetchHeaders, redirect: 'follow' });
      if (!upstream.ok && upstream.status !== 206) {
        return jsonResp({ error: `Không thể tải tệp từ nguồn (${upstream.status})` }, 502, cors);
      }

      const outHeaders = new Headers(cors);
      outHeaders.set('Content-Type', upstream.headers.get('Content-Type') || 'application/octet-stream');
      if (upstream.headers.get('Content-Length')) {
        outHeaders.set('Content-Length', upstream.headers.get('Content-Length'));
      }
      if (upstream.headers.get('Content-Range')) {
        outHeaders.set('Content-Range', upstream.headers.get('Content-Range'));
      }
      outHeaders.set('Accept-Ranges', 'bytes');
      outHeaders.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
      outHeaders.set('Cache-Control', 'no-store');

      return new Response(upstream.body, {
        status: upstream.status,
        headers: outHeaders
      });
    }

    // Main extraction endpoint: POST /api/download (or POST /)
    if (request.method !== 'POST') {
      return jsonResp({ error: 'Method Not Allowed' }, 405, cors);
    }

    // Verify personal PIN if configured
    if (env.API_PIN) {
      const auth = request.headers.get('Authorization') || '';
      if (auth !== `Bearer ${env.API_PIN}`) {
        return jsonResp({ error: 'Sai mã bảo vệ (API Key / PIN)' }, 401, cors);
      }
    }

    if (!env.UPSTREAM_API_URL) {
      return jsonResp({ error: 'Worker chưa cấu hình biến UPSTREAM_API_URL trong Cloudflare Settings' }, 500, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ error: 'Body JSON không hợp lệ' }, 400, cors);
    }

    const mediaUrl = String(body?.url || '').trim();
    const format = String(body?.format || 'mp3').toLowerCase();
    const quality = String(body?.quality || '320').toLowerCase();
    const filenamePattern = String(body?.filenamePattern || 'artist-title');

    try {
      const parsed = new URL(mediaUrl);
      if (!['http:', 'https:'].includes(parsed.protocol) || isBlockedHost(parsed.hostname)) {
        throw new Error('Blocked');
      }
    } catch {
      return jsonResp({ error: 'Đường dẫn video không hợp lệ' }, 400, cors);
    }

    try {
      let result;
      if (mode === 'rapidapi') {
        result = await callRapidApiUpstream({ url: mediaUrl, format, env });
      } else if (mode === 'custom') {
        result = await callCustomUpstream({ url: mediaUrl, format, quality, filenamePattern, env });
      } else {
        result = await callCobaltUpstream({ url: mediaUrl, format, quality, env });
      }

      // Pass through direct binary stream if custom upstream returned raw audio bytes
      if (result.binaryResponse) {
        const outHeaders = new Headers(cors);
        for (const h of ['Content-Type', 'Content-Length', 'Content-Disposition', 'X-Track-Title', 'X-Track-Artist']) {
          const v = result.binaryResponse.headers.get(h);
          if (v) outHeaders.set(h, v);
        }
        return new Response(result.binaryResponse.body, {
          status: result.binaryResponse.status,
          headers: outHeaders
        });
      }

      const proxiedDownloadUrl = await makeSignedProxyUrl(reqUrl.origin, result.directUrl, result.filename, env);
      return jsonResp({
        downloadUrl: proxiedDownloadUrl,
        filename: result.filename,
        title: result.title,
        artist: result.artist
      }, 200, cors);
    } catch (err) {
      return jsonResp({ error: err?.message || 'Lỗi trích xuất âm thanh từ upstream' }, 502, cors);
    }
  }
};
