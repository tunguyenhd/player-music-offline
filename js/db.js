// IndexedDB offline storage layer for Aura Music PWA
// Separates lightweight track metadata from heavy audio ArrayBuffers for fast startup on iPhone Safari.

const DB_NAME = 'AuraMusicDB';
const DB_VERSION = 2;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      const upgradeTx = event.target.transaction;
      if (!db.objectStoreNames.contains('covers')) {
        db.createObjectStore('covers', { keyPath: 'id' });
      }
      // v1 -> v2: move full-size cover art out of track metadata so the library list stays light
      if (event.oldVersion >= 1 && db.objectStoreNames.contains('tracks')) {
        const tracksStore = upgradeTx.objectStore('tracks');
        const coversStore = upgradeTx.objectStore('covers');
        tracksStore.openCursor().onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) return;
          const value = cursor.value;
          if ('coverDataUrl' in value) {
            if (value.coverDataUrl) {
              coversStore.put({ id: value.id, dataUrl: value.coverDataUrl });
              value.hasCover = true;
              value.coverThumb = null;
            } else {
              value.hasCover = false;
            }
            delete value.coverDataUrl;
            cursor.update(value);
          }
          cursor.continue();
        };
      }
      if (!db.objectStoreNames.contains('tracks')) {
        const trackStore = db.createObjectStore('tracks', { keyPath: 'id' });
        trackStore.createIndex('dateAdded', 'dateAdded', { unique: false });
      }
      if (!db.objectStoreNames.contains('audioData')) {
        db.createObjectStore('audioData', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('playlists')) {
        db.createObjectStore('playlists', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch {}
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Không thể mở IndexedDB'));
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('IndexedDB đang bị chặn bởi phiên khác'));
    };
  });
  return dbPromise;
}

// Re-open IndexedDB once automatically if iOS WebKit silently closed the background DB handle
async function openTx(storeNames, mode = 'readonly') {
  let db = await openDB();
  try {
    return db.transaction(storeNames, mode);
  } catch (err) {
    if (err?.name === 'InvalidStateError' || err?.name === 'UnknownError') {
      dbPromise = null;
      db = await openDB();
      return db.transaction(storeNames, mode);
    }
    throw err;
  }
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Lỗi giao dịch IndexedDB'));
    tx.onabort = () => reject(tx.error || new Error('Giao dịch IndexedDB bị hủy'));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function addTrack(trackMeta, arrayBuffer, mimeType, coverDataUrl = null) {
  const tx = await openTx(['tracks', 'audioData', 'covers'], 'readwrite');
  tx.objectStore('tracks').put(trackMeta);
  if (coverDataUrl) {
    tx.objectStore('covers').put({ id: trackMeta.id, dataUrl: coverDataUrl });
  }
  tx.objectStore('audioData').put({
    id: trackMeta.id,
    buffer: arrayBuffer,
    mimeType: mimeType || trackMeta.mimeType || 'audio/mpeg'
  });
  await txDone(tx);
  return trackMeta;
}

export async function getAllTracks() {
  const tx = await openTx('tracks', 'readonly');
  const tracks = await reqPromise(tx.objectStore('tracks').getAll());
  return tracks.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
}

export async function getTrackAudioBlob(id) {
  const tx = await openTx('audioData', 'readonly');
  const record = await reqPromise(tx.objectStore('audioData').get(id));
  if (!record || !record.buffer) return null;
  return new Blob([record.buffer], { type: record.mimeType || 'audio/mpeg' });
}

export async function getCover(id) {
  const tx = await openTx('covers', 'readonly');
  const row = await reqPromise(tx.objectStore('covers').get(id));
  return row ? row.dataUrl : null;
}

export async function setCover(id, dataUrl) {
  const tx = await openTx('covers', 'readwrite');
  if (dataUrl) tx.objectStore('covers').put({ id, dataUrl });
  else tx.objectStore('covers').delete(id);
  await txDone(tx);
}

export async function updateTrackMeta(id, patch) {
  const tx = await openTx('tracks', 'readwrite');
  const store = tx.objectStore('tracks');
  const existing = await reqPromise(store.get(id));
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function deleteTrack(id) {
  const tx = await openTx(['tracks', 'audioData', 'covers', 'playlists'], 'readwrite');
  tx.objectStore('tracks').delete(id);
  tx.objectStore('audioData').delete(id);
  tx.objectStore('covers').delete(id);

  const plStore = tx.objectStore('playlists');
  const playlists = await reqPromise(plStore.getAll());
  for (const pl of playlists) {
    if (Array.isArray(pl.trackIds) && pl.trackIds.includes(id)) {
      pl.trackIds = pl.trackIds.filter((tid) => tid !== id);
      pl.updatedAt = Date.now();
      plStore.put(pl);
    }
  }
  await txDone(tx);
}

export async function clearAllTracks() {
  const tx = await openTx(['tracks', 'audioData', 'covers', 'playlists'], 'readwrite');
  tx.objectStore('tracks').clear();
  tx.objectStore('audioData').clear();
  tx.objectStore('covers').clear();
  const plStore = tx.objectStore('playlists');
  const playlists = await reqPromise(plStore.getAll());
  for (const pl of playlists) {
    pl.trackIds = [];
    pl.updatedAt = Date.now();
    plStore.put(pl);
  }
  await txDone(tx);
}

export async function getAllPlaylists() {
  const tx = await openTx('playlists', 'readonly');
  const playlists = await reqPromise(tx.objectStore('playlists').getAll());
  return playlists.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function savePlaylist(playlist) {
  const tx = await openTx('playlists', 'readwrite');
  tx.objectStore('playlists').put(playlist);
  await txDone(tx);
  return playlist;
}

export async function deletePlaylist(id) {
  const tx = await openTx('playlists', 'readwrite');
  tx.objectStore('playlists').delete(id);
  await txDone(tx);
}

export async function getSetting(key, fallback = null) {
  const tx = await openTx('meta', 'readonly');
  const row = await reqPromise(tx.objectStore('meta').get(key));
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  const tx = await openTx('meta', 'readwrite');
  tx.objectStore('meta').put({ key, value });
  await txDone(tx);
}

export async function setSettings(entries) {
  if (!entries || !entries.length) return;
  const tx = await openTx('meta', 'readwrite');
  const store = tx.objectStore('meta');
  for (const [key, value] of entries) {
    store.put({ key, value });
  }
  await txDone(tx);
}

// Single-transaction startup snapshot (replaces 20+ sequential IndexedDB transactions on iOS Safari)
export async function loadInitialSnapshot() {
  const tx = await openTx(['meta', 'tracks', 'playlists'], 'readonly');
  const [metaRows, tracks, playlists] = await Promise.all([
    reqPromise(tx.objectStore('meta').getAll()),
    reqPromise(tx.objectStore('tracks').getAll()),
    reqPromise(tx.objectStore('playlists').getAll())
  ]);
  const settings = new Map();
  for (const row of metaRows) {
    if (row && typeof row.key === 'string') settings.set(row.key, row.value);
  }
  tracks.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  playlists.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { settings, tracks, playlists };
}

export async function getStorageInfo(tracks = []) {
  const libraryBytes = tracks.reduce((sum, t) => sum + (t.fileSize || 0), 0);
  let quota = null;
  let usage = null;
  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      quota = typeof est.quota === 'number' ? est.quota : null;
      usage = typeof est.usage === 'number' ? est.usage : null;
    } catch {
      // Ignore quota API errors on restricted browsers
    }
  }
  return { libraryBytes, usage, quota };
}
