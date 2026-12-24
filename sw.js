const APP_VERSION = '1.9.7';
const CACHE_NAME = 'aura-music-shell-v18';
const DB_NAME = 'AuraMusicDB';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/app.js',
  './js/db.js',
  './js/metadata.js',
  './js/audio-engine.js',
  './icons/icon.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

const STATIC_MEDIA_RE = /\.(png|svg|jpg|jpeg|webp|ico)$/i;

// Keep the active track's ArrayBuffer warm in SW memory so iOS AVPlayer's sequential
// HTTP 206 byte-range requests resolve in <1ms without re-opening IndexedDB per chunk.
let cachedAudioRecord = null; // { id, buffer, mimeType }

function readAudioFromIndexedDB(trackId) {
  if (cachedAudioRecord && cachedAudioRecord.id === trackId) {
    return Promise.resolve(cachedAudioRecord);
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
          cachedAudioRecord = {
            id: trackId,
            buffer: rec.buffer,
            mimeType: rec.mimeType || 'audio/mpeg'
          };
          resolve(cachedAudioRecord);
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

async function handleOfflineAudioRequest(request, url) {
  try {
    const rawId = url.pathname.split('/offline-audio/').pop() || '';
    const trackId = decodeURIComponent(rawId);
    if (!trackId) return new Response('Missing track ID', { status: 400 });

    const record = await readAudioFromIndexedDB(trackId);
    if (!record || !record.buffer) {
      return new Response('Audio not found', { status: 404 });
    }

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

      // Zero-copy view avoids reallocating large ArrayBuffers on every HTTP 206 Range request
      const chunkLen = end - start + 1;
      const chunk = buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer, start, chunkLen)
        : buffer.slice(start, end + 1);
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

    return new Response(buffer, {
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

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'PING_AUDIO_STREAM') {
    event.ports?.[0]?.postMessage({ ok: true, version: CACHE_NAME, appVersion: APP_VERSION });
    return;
  }
  if (event.data && event.data.type === 'EVICT_AUDIO_CACHE') {
    if (!event.data.trackId || cachedAudioRecord?.id === event.data.trackId) {
      cachedAudioRecord = null;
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
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Virtual HTTP 206 byte-range endpoint for offline tracks (keeps iOS background AVPlayer happy!)
  if (url.pathname.includes('/offline-audio/')) {
    event.respondWith(handleOfflineAudioRequest(request, url));
    return;
  }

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
