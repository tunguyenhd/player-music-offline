const APP_VERSION = '1.9.15';
const CACHE_NAME = 'aura-music-shell-v27';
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

// Keep up to 2 tracks (current + next) warm in SW RAM within a strict 28MB budget
// to avoid iOS Jetsam background kills while keeping HTTP 206 byte-range responses <1ms.
const MAX_AUDIO_CACHE_ITEMS = 2;
const MAX_AUDIO_CACHE_BYTES = 28 * 1024 * 1024;
const audioCache = new Map(); // trackId -> { id, buffer, mimeType, bytes }
const inFlightReads = new Map(); // trackId -> Promise<record|null> (dedups parallel AVPlayer Range reads)
let audioCacheBytes = 0;
let activeTrackId = null;
let swDbPromise = null;

function resetSwDb() {
  swDbPromise = null;
}

function getSwDb() {
  if (swDbPromise) return swDbPromise;
  swDbPromise = new Promise((resolve, reject) => {
    let openReq;
    try {
      openReq = indexedDB.open(DB_NAME);
    } catch (err) {
      swDbPromise = null;
      reject(err);
      return;
    }
    openReq.onerror = () => {
      swDbPromise = null;
      reject(openReq.error || new Error('IDB open failed'));
    };
    openReq.onblocked = () => {
      swDbPromise = null;
      reject(new Error('IDB open blocked'));
    };
    openReq.onsuccess = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains('audioData')) {
        db.close();
        swDbPromise = null;
        resolve(null);
        return;
      }
      db.onversionchange = () => {
        try { db.close(); } catch {}
        swDbPromise = null;
      };
      db.onclose = () => {
        swDbPromise = null;
      };
      resolve(db);
    };
  });
  return swDbPromise;
}

function putAudioCache(trackId, record, { isWarm = false } = {}) {
  if (!trackId || !record?.buffer) return;
  const bytes = record.buffer.byteLength || 0;

  // Never let a background prefetch evict the currently streaming track under RAM budget
  if (isWarm && activeTrackId && trackId !== activeTrackId && audioCache.has(activeTrackId)) {
    const activeBytes = audioCache.get(activeTrackId)?.bytes || 0;
    if (activeBytes + bytes > MAX_AUDIO_CACHE_BYTES) {
      return;
    }
  }

  if (audioCache.has(trackId)) {
    const old = audioCache.get(trackId);
    audioCacheBytes -= old.bytes || 0;
    audioCache.delete(trackId);
  }
  const entry = { ...record, bytes };
  audioCache.set(trackId, entry);
  audioCacheBytes += bytes;

  // Evict oldest non-active entries first while keeping at least the most recently needed track
  while (audioCache.size > 1 && (audioCache.size > MAX_AUDIO_CACHE_ITEMS || audioCacheBytes > MAX_AUDIO_CACHE_BYTES)) {
    let victimKey = null;
    for (const key of audioCache.keys()) {
      if (key !== trackId && key !== activeTrackId) {
        victimKey = key;
        break;
      }
    }
    if (!victimKey) {
      for (const key of audioCache.keys()) {
        if (key !== trackId) {
          victimKey = key;
          break;
        }
      }
    }
    if (!victimKey) break;
    const old = audioCache.get(victimKey);
    audioCacheBytes -= old?.bytes || 0;
    audioCache.delete(victimKey);
  }
}

async function readAudioOnceFromDb(trackId) {
  const db = await getSwDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction('audioData', 'readonly');
    } catch (err) {
      resetSwDb();
      reject(err);
      return;
    }
    const req = tx.objectStore('audioData').get(trackId);
    req.onsuccess = () => {
      const rec = req.result || null;
      if (rec && rec.buffer) {
        resolve({
          id: trackId,
          buffer: rec.buffer,
          mimeType: rec.mimeType || 'audio/mpeg'
        });
      } else {
        resolve(null);
      }
    };
    req.onerror = () => reject(req.error || new Error('IDB get failed'));
    tx.onerror = () => reject(tx.error || new Error('IDB tx error'));
    tx.onabort = () => reject(tx.error || new Error('IDB tx aborted'));
  });
}

function readAudioFromIndexedDB(trackId) {
  if (audioCache.has(trackId)) {
    const hit = audioCache.get(trackId);
    // Refresh LRU order
    audioCache.delete(trackId);
    audioCache.set(trackId, hit);
    return Promise.resolve(hit);
  }
  if (inFlightReads.has(trackId)) {
    return inFlightReads.get(trackId);
  }

  const job = (async () => {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const record = await readAudioOnceFromDb(trackId);
        if (record && record.buffer) {
          putAudioCache(trackId, record, { isWarm: false });
          return record;
        }
        return null;
      } catch (err) {
        lastErr = err;
        resetSwDb();
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    }
    throw lastErr;
  })().finally(() => {
    inFlightReads.delete(trackId);
  });

  inFlightReads.set(trackId, job);
  return job;
}

async function warmAudioCacheIds(trackIds) {
  const unique = Array.from(new Set((trackIds || []).filter(Boolean))).slice(0, MAX_AUDIO_CACHE_ITEMS);
  if (unique.length) activeTrackId = unique[0];
  const missing = unique.filter((id) => !audioCache.has(id) && !inFlightReads.has(id));
  if (!missing.length) return;
  try {
    const db = await getSwDb();
    if (!db) return;
    await new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction('audioData', 'readonly');
      } catch {
        resetSwDb();
        resolve();
        return;
      }
      const store = tx.objectStore('audioData');
      for (const id of missing) {
        const req = store.get(id);
        req.onsuccess = () => {
          const rec = req.result;
          if (rec && rec.buffer) {
            putAudioCache(id, { id, buffer: rec.buffer, mimeType: rec.mimeType || 'audio/mpeg' }, { isWarm: id !== activeTrackId });
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    resetSwDb();
  }
}

async function handleOfflineAudioRequest(request, url) {
  try {
    const rawId = url.pathname.split('/offline-audio/').pop() || '';
    const trackId = decodeURIComponent(rawId);
    if (!trackId) return new Response('Missing track ID', { status: 400 });
    activeTrackId = trackId;

    const record = await readAudioFromIndexedDB(trackId);
    if (!record || !record.buffer || !record.buffer.byteLength) {
      return new Response('Audio not found', { status: 404 });
    }

    const isHead = request.method === 'HEAD';
    const buffer = record.buffer;
    const total = buffer.byteLength;
    const mime = record.mimeType || 'audio/mpeg';
    const etag = `"${trackId}-${total}"`;
    const rangeHeader = request.headers.get('range');

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
      if (!match || (match[1] === '' && match[2] === '')) {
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
          'ETag': etag,
          'Cache-Control': 'private, max-age=3600'
        }
      });
    }

    return new Response(isHead ? null : buffer, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes',
        'ETag': etag,
        'Cache-Control': 'private, max-age=3600'
      }
    });
  } catch {
    return new Response('Failed to stream offline audio', { status: 500 });
  }
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'KEEPALIVE_AUDIO') {
    return;
  }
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
      activeTrackId = null;
    } else if (audioCache.has(event.data.trackId)) {
      audioCacheBytes -= audioCache.get(event.data.trackId)?.bytes || 0;
      audioCache.delete(event.data.trackId);
      if (activeTrackId === event.data.trackId) activeTrackId = null;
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
