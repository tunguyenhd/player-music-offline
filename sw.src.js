const APP_VERSION = '1.9.10';
const CACHE_NAME = 'aura-music-shell-v21';
const DB_NAME = 'AuraMusicDB';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './dist/styles.min.css',
  './dist/app.min.js',
  './icons/icon.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

const STATIC_MEDIA_RE = /\.(png|svg|jpg|jpeg|webp|ico)$/i;

// Keep up to 3 tracks (prev, current, next) warm in SW RAM so Lock Screen Next/Back
// HTTP 206 byte-range requests resolve in <1ms without cold-opening IndexedDB in background.
const MAX_AUDIO_CACHE_ITEMS = 3;
const MAX_AUDIO_CACHE_BYTES = 64 * 1024 * 1024;
const audioCache = new Map(); // trackId -> { id, buffer, mimeType, bytes }
let audioCacheBytes = 0;

function putAudioCache(trackId, record) {
  if (!trackId || !record?.buffer) return;
  const bytes = record.buffer.byteLength || 0;
  if (audioCache.has(trackId)) {
    const old = audioCache.get(trackId);
    audioCacheBytes -= old.bytes || 0;
    audioCache.delete(trackId);
  }
  const entry = { ...record, bytes };
  audioCache.set(trackId, entry);
  audioCacheBytes += bytes;

  // Evict oldest entries while keeping at least the most recently added track
  while (audioCache.size > 1 && (audioCache.size > MAX_AUDIO_CACHE_ITEMS || audioCacheBytes > MAX_AUDIO_CACHE_BYTES)) {
    const oldestKey = audioCache.keys().next().value;
    const old = audioCache.get(oldestKey);
    audioCacheBytes -= old?.bytes || 0;
    audioCache.delete(oldestKey);
  }
}

function readAudioFromIndexedDB(trackId) {
  if (audioCache.has(trackId)) {
    const hit = audioCache.get(trackId);
    // Refresh LRU order
    audioCache.delete(trackId);
    audioCache.set(trackId, hit);
    return Promise.resolve(hit);
  }
  return new Promise((resolve, reject) => {
    const openReq = indexedDB.open(DB_NAME);
    openReq.onerror = () => reject(openReq.error);
    openReq.onsuccess = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains('audioData')) {
        db.close();
        resolve(null);
        return;
      }
      const tx = db.transaction('audioData', 'readonly');
      const req = tx.objectStore('audioData').get(trackId);
      req.onsuccess = () => {
        const rec = req.result || null;
        db.close();
        if (rec && rec.buffer) {
          const record = {
            id: trackId,
            buffer: rec.buffer,
            mimeType: rec.mimeType || 'audio/mpeg'
          };
          putAudioCache(trackId, record);
          resolve(record);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    };
  });
}

async function warmAudioCacheIds(trackIds) {
  const unique = Array.from(new Set((trackIds || []).filter(Boolean))).slice(0, MAX_AUDIO_CACHE_ITEMS);
  const missing = unique.filter((id) => !audioCache.has(id));
  if (!missing.length) return;
  return new Promise((resolve) => {
    const openReq = indexedDB.open(DB_NAME);
    openReq.onerror = () => resolve();
    openReq.onsuccess = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains('audioData')) {
        db.close();
        resolve();
        return;
      }
      const tx = db.transaction('audioData', 'readonly');
      const store = tx.objectStore('audioData');
      for (const id of missing) {
        const req = store.get(id);
        req.onsuccess = () => {
          const rec = req.result;
          if (rec && rec.buffer) {
            putAudioCache(id, { id, buffer: rec.buffer, mimeType: rec.mimeType || 'audio/mpeg' });
          }
        };
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    };
  });
}

async function handleOfflineAudioRequest(request, url) {
  try {
    const rawId = url.pathname.split('/offline-audio/').pop() || '';
    const trackId = decodeURIComponent(rawId);
    if (!trackId) return new Response('Missing track ID', { status: 400 });

    const record = await readAudioFromIndexedDB(trackId);
    if (!record || !record.buffer) {
      return new Response('Audio not found', { status: 404 });
    }

    const isHead = request.method === 'HEAD';
    const buffer = record.buffer;
    const total = buffer.byteLength;
    const mime = record.mimeType || 'audio/mpeg';
    const rangeHeader = request.headers.get('range');

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
      if (!match) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}` }
        });
      }

      let start;
      let end;
      if (match[1] === '' && match[2] !== '') {
        // Suffix byte range: bytes=-N
        const suffixLen = parseInt(match[2], 10);
        start = Math.max(0, total - suffixLen);
        end = total - 1;
      } else {
        start = match[1] ? parseInt(match[1], 10) : 0;
        end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start >= total || start > end) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}` }
        });
      }

      const chunkLen = end - start + 1;
      const chunk = isHead
        ? null
        : (buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer, start, chunkLen)
          : buffer.slice(start, end + 1));
      return new Response(chunk, {
        status: 206,
        statusText: 'Partial Content',
        headers: {
          'Content-Type': mime,
          'Content-Length': String(chunkLen),
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        }
      });
    }

    return new Response(isHead ? null : buffer, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      }
    });
  } catch {
    return new Response('Failed to stream offline audio', { status: 500 });
  }
}

async function handleOfflineCoverRequest(url) {
  try {
    const rawId = url.pathname.split('/offline-cover/').pop() || '';
    const trackId = decodeURIComponent(rawId);
    if (!trackId) return new Response('Missing ID', { status: 400 });
    const dataUrl = await new Promise((resolve) => {
      const openReq = indexedDB.open(DB_NAME);
      openReq.onerror = () => resolve(null);
      openReq.onsuccess = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains('covers')) {
          db.close();
          resolve(null);
          return;
        }
        const tx = db.transaction('covers', 'readonly');
        const req = tx.objectStore('covers').get(trackId);
        req.onsuccess = () => { db.close(); resolve(req.result?.dataUrl || null); };
        req.onerror = () => { db.close(); resolve(null); };
      };
    });
    if (!dataUrl || !dataUrl.startsWith('data:')) {
      return new Response('Cover not found', { status: 404 });
    }
    const comma = dataUrl.indexOf(',');
    const meta = dataUrl.slice(5, comma);
    const mime = meta.split(';')[0] || 'image/jpeg';
    const binStr = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'public, max-age=86400'
      }
    });
  } catch {
    return new Response('Cover error', { status: 500 });
  }
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'PING_AUDIO_STREAM') {
    event.ports?.[0]?.postMessage({ ok: true, version: CACHE_NAME, appVersion: APP_VERSION });
    return;
  }
  if (event.data && event.data.type === 'WARM_AUDIO_CACHE') {
    event.waitUntil(warmAudioCacheIds(event.data.trackIds));
    return;
  }
  if (event.data && event.data.type === 'EVICT_AUDIO_CACHE') {
    if (!event.data.trackId) {
      audioCache.clear();
      audioCacheBytes = 0;
    } else if (audioCache.has(event.data.trackId)) {
      audioCacheBytes -= audioCache.get(event.data.trackId)?.bytes || 0;
      audioCache.delete(event.data.trackId);
    }
  }
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(
        APP_SHELL.map((url) =>
          fetch(new Request(url, { cache: 'reload' }))
            .then((res) => (res.ok ? cache.put(url, res) : undefined))
            .catch(() => cache.add(url))
        )
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Virtual HTTP 206 byte-range endpoint for offline tracks (supports GET & HEAD for iOS AVPlayer!)
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.includes('/offline-audio/')) {
    event.respondWith(handleOfflineAudioRequest(request, url));
    return;
  }

  // Virtual HTTPS cover endpoint so iOS Lock Screen MediaMetadata uses real URLs instead of huge data: URIs
  if (request.method === 'GET' && url.pathname.includes('/offline-cover/')) {
    event.respondWith(handleOfflineCoverRequest(url));
    return;
  }

  if (request.method !== 'GET') return;

  // Binary icons/images: cache-first for instant loads and low battery use
  if (STATIC_MEDIA_RE.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // HTML, CSS, JS, manifest: network-first with 2.5s timeout fallback so slow/flaky 4G opens immediately from cache
  event.respondWith((async () => {
    const cacheKey = request.mode === 'navigate' ? './index.html' : request;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(request, { signal: controller.signal });
      clearTimeout(timer);
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, copy));
      }
      return response;
    } catch {
      clearTimeout(timer);
      const cached = await caches.match(cacheKey);
      if (cached) return cached;
      return fetch(request);
    }
  })());
});
