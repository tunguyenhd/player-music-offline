// IndexedDB offline storage layer for Aura Music PWA
// Separates lightweight track metadata from heavy audio ArrayBuffers for fast startup on iPhone Safari.

const DB_NAME = 'AuraMusicDB';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Không thể mở IndexedDB'));
  });
  return dbPromise;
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

export async function addTrack(trackMeta, arrayBuffer, mimeType) {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'audioData'], 'readwrite');
  tx.objectStore('tracks').put(trackMeta);
  tx.objectStore('audioData').put({
    id: trackMeta.id,
    buffer: arrayBuffer,
    mimeType: mimeType || trackMeta.mimeType || 'audio/mpeg'
  });
  await txDone(tx);
  return trackMeta;
}

export async function getAllTracks() {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readonly');
  const tracks = await reqPromise(tx.objectStore('tracks').getAll());
  return tracks.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
}

export async function getTrackAudioBlob(id) {
  const db = await openDB();
  const tx = db.transaction('audioData', 'readonly');
  const record = await reqPromise(tx.objectStore('audioData').get(id));
  if (!record || !record.buffer) return null;
  return new Blob([record.buffer], { type: record.mimeType || 'audio/mpeg' });
}

export async function updateTrackMeta(id, patch) {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readwrite');
  const store = tx.objectStore('tracks');
  const existing = await reqPromise(store.get(id));
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function deleteTrack(id) {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'audioData', 'playlists'], 'readwrite');
  tx.objectStore('tracks').delete(id);
  tx.objectStore('audioData').delete(id);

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
  const db = await openDB();
  const tx = db.transaction(['tracks', 'audioData', 'playlists'], 'readwrite');
  tx.objectStore('tracks').clear();
  tx.objectStore('audioData').clear();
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
  const db = await openDB();
  const tx = db.transaction('playlists', 'readonly');
  const playlists = await reqPromise(tx.objectStore('playlists').getAll());
  return playlists.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function savePlaylist(playlist) {
  const db = await openDB();
  const tx = db.transaction('playlists', 'readwrite');
  tx.objectStore('playlists').put(playlist);
  await txDone(tx);
  return playlist;
}

export async function deletePlaylist(id) {
  const db = await openDB();
  const tx = db.transaction('playlists', 'readwrite');
  tx.objectStore('playlists').delete(id);
  await txDone(tx);
}

export async function getSetting(key, fallback = null) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readonly');
  const row = await reqPromise(tx.objectStore('meta').get(key));
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key, value });
  await txDone(tx);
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
