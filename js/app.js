import {
  openDB,
  loadInitialSnapshot,
  addTrack,
  getAllTracks,
  getTrackAudioBlob,
  updateTrackMeta,
  deleteTrack,
  clearAllTracks,
  getAllPlaylists,
  savePlaylist,
  deletePlaylist,
  getSetting,
  setSetting,
  setSettings,
  getStorageInfo,
  getCover,
  setCover
} from './db.js';
import {
  extractTrackMetadata,
  processCoverImage,
  makeThumbFromDataUrl,
  getFallbackPalette,
  formatTime,
  formatBytes
} from './metadata.js';
import { AudioEngine, EQ_BANDS, EQ_PRESETS } from './audio-engine.js';

const APP_VERSION = '1.9.16';
const QUICK_POS_KEY = 'aura_last_pos';

function saveQuickPosition(trackId, pos) {
  if (!trackId || !Number.isFinite(pos) || pos < 0) return;
  try {
    localStorage.setItem(QUICK_POS_KEY, JSON.stringify({ id: trackId, pos, ts: Date.now() }));
  } catch {}
}

function readQuickPosition(trackId) {
  if (!trackId) return null;
  try {
    const raw = localStorage.getItem(QUICK_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.id === trackId && Number.isFinite(parsed.pos) && parsed.pos >= 0) {
      return parsed.pos;
    }
  } catch {}
  return null;
}

// Reuse a single locale collator for fast O(N log N) sorting
const viCollator = new Intl.Collator('vi', { sensitivity: 'base', numeric: true });

// Yield to main thread during batch imports / thumbnail backfills (Modern Web Guidance)
function yieldToMain() {
  if ('scheduler' in window && typeof window.scheduler?.yield === 'function') {
    return window.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Safe ID generator (works on both HTTPS and HTTP LAN IPs on iOS Safari)
function makeId(prefix = 'trk') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// DOM Helper
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// Icons
const ICON_PLAY = '<path d="M8 5.14v14l11-7-11-7z"/>';
const ICON_PAUSE = '<rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/>';
const ICON_HEART = '<path d="M12 21s-7-4.35-9.33-8.36C.64 9.2 2.4 5 6.2 5c2.1 0 3.7 1.15 4.8 2.7C12.1 6.15 13.7 5 15.8 5c3.8 0 5.56 4.2 3.53 7.64C19 16.65 12 21 12 21z"/>';
const ICON_NOTE_SVG = `<svg aria-hidden="true" viewBox="0 0 24 24" width="46%" height="46%" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;

// Application State
const state = {
  tracks: [],
  trackMap: new Map(),
  playlists: [],
  activeTab: 'library',
  browseSubTab: 'albums',
  detailContext: null, // { type: 'album'|'artist'|'smart'|'playlist', key, title, subtitle }
  searchQuery: '',
  filterFavOnly: false,
  sortBy: 'date-desc',

  // Playback queue
  queue: [],
  originalQueue: [],
  queueIndex: -1,
  queueSourceLabel: 'Thư viện',
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'one'

  // UI states
  showRemainingTime: false,
  isSeeking: false,
  lastShownSec: -1,
  lastShownDur: -1,
  lastShownRemaining: false,
  lastBadgesHtml: '',
  dirtyViews: { library: true, browse: true, playlists: true, download: true },
  menuTargetTrackId: null,
  playlistPickerTrackId: null,
  editTargetTrackId: null,
  editCoverDraft: undefined, // undefined = unchanged, null = removed, string = new dataURL
  theme: 'dark',
  lastPositionSaveAt: 0,
  deferredInstallPrompt: null,
  toastTimer: null,
  searchTimer: null,
  coverCache: new Map(), // trackId -> full-size cover dataURL (small LRU)
  preloadedTracks: new Map(), // trackId -> { objectUrl, coverUrl } (keeps both prev & next ready synchronously!)
  swAudioReady: false, // confirmed via PING_AUDIO_STREAM handshake with SW v8+
  swKeepaliveTimer: null,
  lastRecoveryKey: null,
  bgPendingUiSync: false, // true if track changed while screen locked; syncs DOM on unlock
  trackPersistTimer: null,
  dspEnabled: false, // Persisted EQ/DSP toggle state (auto-engages on first play gesture after reopen)

  // Save path & Download from link FE state
  saveMode: 'files-share', // 'files-share' | 'browser-downloads' | 'custom-folder'
  saveFolderHandle: null, // FileSystemDirectoryHandle (Desktop Chrome/Edge)
  saveFolderLabel: 'AuraMusic',
  saveFilenamePattern: 'artist-title', // 'artist-title' | 'title' | 'original'
  dlApiUrl: '',
  dlApiToken: '',
  dlFormat: 'mp3', // 'mp3' | 'm4a' | 'webm' | 'aac' | 'flac' | 'opus' | 'ogg' | 'wav' | '360' | '480' | '720' | '1080'
  dlHistory: [],
  dlBusy: false,
  isPickingFolder: false,
  isTestingApi: false,
  isImporting: false,
  duplicateGroups: [], // [{ id, reason, reasonLabel, tracks: [...] }]
  sleepCustomHours: 0,
  sleepCustomMinutes: 20,
  pendingDownloadedFile: null // { blob, filename, title, artist, mimeType }
};

const engine = new AudioEngine($('#audio-player'));

// Range Slider Sync Utility (sets --slider-progress directly so Safari 14-18 renders track fill reliably)
function syncRangeSlider(el) {
  if (!el) return;
  const min = el.min !== '' ? Number(el.min) : 0;
  const max = el.max !== '' ? Number(el.max) : 100;
  const val = Number(el.value) || 0;
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  el.style.setProperty('--attr-min', min);
  el.style.setProperty('--attr-max', max);
  el.style.setProperty('--control-value', val);
  el.style.setProperty('--slider-progress', `${pct}%`);
}

// Toast Notification
function showToast(msg, durationMs = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('is-visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.classList.remove('is-visible');
  }, durationMs);
}

// Safe Cover Renderer (list rows / mini player use the small thumbnail)
function renderCoverHTML(track, fallbackSeed = 'aura', fullUrl = null) {
  const src = fullUrl || track?.coverThumb;
  if (src) {
    return `<img src="${src}" alt="" loading="lazy" decoding="async" draggable="false">`;
  }
  const pal = getFallbackPalette(track ? `${track.title}-${track.artist}` : fallbackSeed);
  return `<div class="cover-fallback" style="background: linear-gradient(135deg, ${pal.bg1}, ${pal.bg2});">${ICON_NOTE_SVG}</div>`;
}

const COVER_CACHE_MAX = 6;

function putCoverCache(trackId, dataUrl) {
  if (!trackId || !dataUrl) return;
  if (state.coverCache.has(trackId)) {
    state.coverCache.delete(trackId);
  }
  state.coverCache.set(trackId, dataUrl);
  if (state.coverCache.size > COVER_CACHE_MAX) {
    state.coverCache.delete(state.coverCache.keys().next().value);
  }
}

async function getFullCoverUrl(track) {
  if (!track || !track.hasCover) return null;
  if (state.coverCache.has(track.id)) {
    const url = state.coverCache.get(track.id);
    putCoverCache(track.id, url); // refresh LRU order
    return url;
  }
  const url = await getCover(track.id).catch(() => null);
  if (url) putCoverCache(track.id, url);
  return url;
}

// One-time background job: build small thumbnails for tracks migrated from the v1 database
async function backfillThumbnails() {
  const pending = state.tracks.filter((t) => t.hasCover && !t.coverThumb);
  if (!pending.length) return;
  for (const t of pending) {
    const full = await getCover(t.id).catch(() => null);
    const thumb = await makeThumbFromDataUrl(full);
    const updated = await updateTrackMeta(t.id, thumb ? { coverThumb: thumb } : { hasCover: Boolean(full) });
    if (updated) {
      state.trackMap.set(t.id, updated);
      const idx = state.tracks.findIndex((x) => x.id === t.id);
      if (idx >= 0) state.tracks[idx] = updated;
    }
    await yieldToMain(); // yield to keep UI responsive
  }
  renderAllViews();
  const cur = getCurrentTrack();
  if (cur) updateNowPlayingMeta(state.trackMap.get(cur.id));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getCurrentTrack() {
  if (state.queueIndex < 0 || state.queueIndex >= state.queue.length) return null;
  return state.trackMap.get(state.queue[state.queueIndex]) || null;
}

// Dialog Light-Dismiss Fallback for Safari (Modern Web Guidance)
function initDialogHelpers() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of $$('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e, dialog)) dialog.close();
      });
    }
  }

  // Close buttons inside dialogs
  for (const btn of $$('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      const dlg = btn.closest('dialog');
      if (dlg?.open) dlg.close();
    });
  }
}

// Reusable Native Confirmation Dialog
function askConfirm({ title, message, okLabel = 'Xác nhận' }) {
  return new Promise((resolve) => {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    $('#btn-confirm-ok').textContent = okLabel;

    const onClose = () => {
      const confirmed = dlg.returnValue === 'confirm';
      dlg.returnValue = ''; // Reset per Modern Web Guidance
      dlg.removeEventListener('close', onClose);
      resolve(confirmed);
    };
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

// Theme Management
const systemDarkMql = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(theme) {
  state.theme = theme || 'dark';
  const root = document.documentElement;
  if (state.theme === 'system') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', state.theme);
  }

  const isDark = state.theme === 'dark' || (state.theme === 'system' && systemDarkMql.matches);
  const metaTheme = $('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', isDark ? '#090a12' : '#f4f5fa');
  }

  for (const btn of $$('[data-theme-choice]')) {
    btn.classList.toggle('is-active', btn.dataset.themeChoice === state.theme);
  }
}

systemDarkMql.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme('system');
});

// PWA & iPhone Detection
function isStandaloneMode() {
  return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

function isIOSDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function initIOSViewportAndFeatures() {
  if (!('switch' in HTMLInputElement.prototype)) {
    document.documentElement.classList.add('no-native-switch');
  }

  const syncViewport = () => {
    const standalone = isStandaloneMode();
    document.documentElement.classList.toggle('is-standalone', standalone);
    // Use visualViewport in Safari tabs (tracks dynamic URL bar & keyboard),
    // and exact window.innerHeight in standalone mode (avoids 44px push-off under black status bar!)
    const h = (!standalone && window.visualViewport)
      ? window.visualViewport.height
      : window.innerHeight;
    if (h > 0) {
      document.documentElement.style.setProperty('--app-height', `${Math.round(h)}px`);
    }
  };

  syncViewport();
  window.addEventListener('resize', syncViewport);
  window.addEventListener('orientationchange', () => setTimeout(syncViewport, 120));
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
  }

  // Lock pinch-to-zoom & prevent iOS WebKit rubber-band bounce when dragging on fixed UI chrome
  // (header, bottom nav, mini-player, dialog headers) while keeping native smooth scroll in lists/sheets.
  for (const evt of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
  }

  // Block accidental text selection on double/triple-click or drag outside text inputs
  const isEditableTarget = (node) => {
    const el = node && node.nodeType === 1 ? node : node?.parentElement;
    return Boolean(el && el.closest('input, textarea, [contenteditable="true"]'));
  };
  document.addEventListener('selectstart', (e) => {
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
  });
  document.addEventListener('mousedown', (e) => {
    if (e.detail > 1 && !isEditableTarget(e.target)) {
      e.preventDefault();
    }
  });

  let lastTouchY = 0;
  let touchScroller = null;
  let touchSkipGuard = false;
  let touchCanScroll = false;

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      lastTouchY = e.touches[0].clientY;
      touchSkipGuard = Boolean(e.target.closest('input[type="range"], textarea'));
      if (touchSkipGuard) {
        touchScroller = null;
        touchCanScroll = false;
        return;
      }
      touchScroller = e.target.closest('.wheel-scroll, .app-main, .sheet-body');
      touchCanScroll = Boolean(touchScroller && touchScroller.scrollHeight > touchScroller.clientHeight + 1);
    }
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    // Block multi-touch pinch zoom on iOS Safari / Standalone PWA
    if (e.touches.length > 1) {
      e.preventDefault();
      return;
    }
    // Keep range sliders and multiline textareas natively draggable/scrollable
    if (touchSkipGuard) return;

    if (!touchScroller || !touchCanScroll) {
      // Touch on fixed chrome (.app-header, .tab-bar, .mini-player, .np-top-bar, .sheet-header, etc.)
      e.preventDefault();
      return;
    }

    const curY = e.touches[0].clientY;
    const dy = curY - lastTouchY;
    lastTouchY = curY;
    const atTop = touchScroller.scrollTop <= 0;
    const atBottom = touchScroller.scrollTop + touchScroller.clientHeight >= touchScroller.scrollHeight - 1;
    if ((atTop && dy > 0) || (atBottom && dy < 0)) {
      e.preventDefault();
    }
  }, { passive: false });
}

function updateVersionUI(swVersion = null) {
  const badge = $('#app-version-badge');
  if (badge) badge.textContent = `v${APP_VERSION}`;
  const swEl = $('#sw-version-text');
  if (!swEl) return;
  if (!('serviceWorker' in navigator)) {
    swEl.textContent = 'Trình duyệt không hỗ trợ Service Worker';
    return;
  }
  if (swVersion) {
    swEl.textContent = `Service Worker: ${swVersion} • Stream nền HTTP 206 sẵn sàng`;
  } else if (navigator.serviceWorker.controller) {
    swEl.textContent = 'Service Worker: phiên bản cũ (nhấn Cập nhật để đồng bộ)';
  } else {
    swEl.textContent = 'Service Worker: chưa kích hoạt (cần HTTPS hoặc tải lại)';
  }
}

function probeSwAudioSupport() {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) {
    state.swAudioReady = false;
    updateVersionUI(null);
    return;
  }
  try {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      state.swAudioReady = false;
      updateVersionUI(null);
    }, 2500);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      state.swAudioReady = Boolean(e.data?.ok);
      updateVersionUI(e.data?.version || null);
      if (state.swAudioReady) {
        if (engine.isPlaying) startSwKeepalive();
        if (state.queue.length >= 1) {
          warmSwAdjacentNow();
          preloadAdjacentTracks().catch(() => {});
        }
      }
    };
    ctrl.postMessage({ type: 'PING_AUDIO_STREAM' }, [channel.port2]);
  } catch {
    state.swAudioReady = false;
    updateVersionUI(null);
  }
}

function initPWA() {
  initIOSViewportAndFeatures();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {
        // Service worker requires HTTPS or localhost; silently ignore on HTTP LAN IPs
      });
    navigator.serviceWorker.addEventListener('controllerchange', probeSwAudioSupport);
    probeSwAudioSupport();
  }

  const standalone = isStandaloneMode();
  const statusEl = $('#pwa-status-text');
  if (standalone) {
    statusEl.textContent = 'Đang chạy dạng Ứng dụng độc lập (Standalone)';
    $('#btn-install-header').hidden = true;
    $('#ios-install-banner').hidden = true;
  } else {
    statusEl.textContent = isIOSDevice()
      ? 'Đang mở trên trình duyệt iPhone — Có thể thêm ra Màn hình chính'
      : 'Đang mở trên trình duyệt — Hỗ trợ cài đặt PWA';
    const dismissed = localStorage.getItem('aura_banner_dismissed') === '1';
    if (!dismissed) {
      $('#ios-install-banner').hidden = false;
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    $('#install-prompt-box').hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    $('#install-prompt-box').hidden = true;
    $('#ios-install-banner').hidden = true;
    $('#btn-install-header').hidden = true;
    statusEl.textContent = 'Đã cài đặt thành ứng dụng';
    showToast('Đã cài đặt Aura Music thành công!');
  });
}

// Data Loading & Refresh
function applyLibraryData(dbTracks, playlists) {
  state.tracks = [...dbTracks].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  state.trackMap = new Map(state.tracks.map((t) => [t.id, t]));
  state.playlists = playlists;

  // Prune removed IDs from active queue
  if (state.queue.length) {
    const prevCurrentId = state.queue[state.queueIndex];
    state.queue = state.queue.filter((id) => state.trackMap.has(id));
    state.originalQueue = state.originalQueue.filter((id) => state.trackMap.has(id));
    state.queueIndex = prevCurrentId ? state.queue.indexOf(prevCurrentId) : -1;
  }

  state.duplicateGroups = computeDuplicateGroups(state.tracks);
  syncDuplicateWarningUI();

  renderAllViews();
  if (state.activeTab === 'settings') {
    updateStorageDisplay();
  }
  if ($('#duplicates-dialog')?.open) {
    renderDuplicatesSheet();
  }
}

async function loadLibraryData() {
  const [dbTracks, playlists] = await Promise.all([
    getAllTracks(),
    getAllPlaylists()
  ]);
  applyLibraryData(dbTracks, playlists);
}

async function updateStorageDisplay() {
  const { libraryBytes, usage, quota } = await getStorageInfo(state.tracks);
  $('#storage-usage-text').textContent = `${state.tracks.length} bài • ${formatBytes(libraryBytes)}`;
  const bar = $('#storage-bar');
  const desc = $('#storage-quota-text');
  if (quota && usage !== null) {
    const pct = Math.min(100, Math.max(1, Math.round((usage / quota) * 100)));
    bar.value = state.tracks.length ? pct : 0;
    desc.textContent = `Tổng dung lượng trình duyệt cấp: ${formatBytes(usage)} / ${formatBytes(quota)} (${pct}%)`;
  } else {
    bar.value = state.tracks.length ? Math.min(100, Math.round((libraryBytes / (500 * 1024 * 1024)) * 100)) : 0;
    desc.textContent = 'Nhạc đã nhập được lưu trực tiếp trong bộ nhớ offline của ứng dụng trên thiết bị.';
  }
}

// File Import (Audio) with iOS batch resilience & 2-tier deduplication
const AUDIO_EXT_RE = /\.(mp3|m4a|m4b|m4r|aac|wav|flac|ogg|oga|opus|webm|weba|mp4|caf|aif|aiff|aifc|alac|wma|amr|3gp|mka|mpeg|mpga|mp2)$/i;

function isAudioFile(file) {
  if (!file) return false;
  if (file.type && (file.type.startsWith('audio/') || file.type === 'application/ogg')) return true;
  return AUDIO_EXT_RE.test(file.name || '');
}

function normalizeTextKey(str) {
  return String(str || '').normalize('NFC').trim().toLowerCase();
}

function normalizeBaseName(name) {
  return normalizeTextKey(String(name || '').replace(/\.[^/.]+$/, ''));
}

// Strip OS/iPhone copy suffixes (" 2".." 99", " (1)", " copy", " bản sao") for duplicate-warning detection.
// Note: iOS/macOS Files never appends " 1" on duplicate (starts at " 2"), so trailing " 1" is preserved.
function stripCopySuffix(fileName) {
  let base = normalizeBaseName(fileName);
  let prev;
  do {
    prev = base;
    base = base
      .replace(/\s*\(\d{1,3}\)\s*$/, '')
      .replace(/[\s._-]+(?:copy|bản\s*sao)(?:\s*\d{1,3})?\s*$/, '')
      .replace(/\s+(?:[2-9]|[1-9]\d)\s*$/, '')
      .trim();
  } while (base && base !== prev);
  return base || normalizeBaseName(fileName);
}

function hasCopySuffix(fileName) {
  const raw = normalizeBaseName(fileName);
  return raw !== stripCopySuffix(fileName);
}

function makeFileDupKey(fileName, fileSize) {
  const normName = normalizeTextKey(fileName);
  const size = Number(fileSize) || 0;
  if (!normName) return null;
  return size > 0 ? `${normName}::${size}` : normName;
}

// Fast <0.1ms binary fingerprint (head + middle + tail 4KB + byteLength) for exact-copy detection
// without false-positiving on distinct uncompressed WAV / CBR tracks of identical length.
function computeAudioContentHash(buffer) {
  if (!buffer || !buffer.byteLength) return null;
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  let h1 = 2166136261 ^ len;
  let h2 = 33554467 ^ len;
  const sample = (start, count) => {
    const end = Math.min(len, start + count);
    for (let i = start; i < end; i += 4) {
      const b = bytes[i];
      h1 = Math.imul(h1 ^ b, 16777619);
      h2 = Math.imul(h2 ^ (b + (i & 0xff)), 2246822519);
    }
  };
  sample(0, 4096);
  if (len > 8192) sample((len >> 1) - 2048, 4096);
  if (len > 4096) sample(Math.max(0, len - 4096), 4096);
  return `${len.toString(36)}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

// O(N) bucket + Union-Find duplicate detector across library tracks
// Detects:
// 1. Exact binary copies via contentHash (even if renamed, e.g. A.mp3 + "A 2.mp3" or any renamed copy)
// 2. Legacy/session copies via identical fileSize + matching metadata/copy-stripped filename
// 3. Same song in different formats/bitrates (matching title+real artist, or base+copy suffix+close duration)
function computeDuplicateGroups(tracks) {
  const n = tracks.length;
  if (n < 2) return [];

  const parent = Array.from({ length: n }, (_, i) => i);
  const exactFlags = new Uint8Array(n);

  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b, isExact) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
      if (exactFlags[rb]) exactFlags[ra] = 1;
    }
    if (isExact) exactFlags[ra] = 1;
  };

  const normTitles = new Array(n);
  const normArtists = new Array(n);
  const rawBases = new Array(n);
  const strippedBases = new Array(n);
  const byHash = new Map();
  const bySize = new Map();
  const byTitle = new Map();
  const byBase = new Map();

  const pushBucket = (map, key, idx) => {
    if (!key) return;
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(idx);
  };

  for (let i = 0; i < n; i++) {
    const t = tracks[i];
    normTitles[i] = normalizeTextKey(t.title);
    normArtists[i] = normalizeTextKey(t.artist);
    rawBases[i] = normalizeBaseName(t.fileName || t.title || '');
    strippedBases[i] = stripCopySuffix(t.fileName || t.title || '');
    if (t.contentHash) pushBucket(byHash, t.contentHash, i);
    if ((t.fileSize || 0) > 0) pushBucket(bySize, t.fileSize, i);
    pushBucket(byTitle, normTitles[i], i);
    pushBucket(byBase, strippedBases[i], i);
  }

  const isRealArtist = (a) => Boolean(a) && a !== 'nghệ sĩ chưa rõ' && a !== 'unknown artist';
  const closeDur = (i, j, maxTol) => {
    const da = tracks[i].duration || 0;
    const db = tracks[j].duration || 0;
    if (da <= 0 || db <= 0) return false;
    const adaptiveTol = Math.min(maxTol, Math.max(0.25, Math.min(da, db) * 0.03));
    return Math.abs(da - db) <= adaptiveTol;
  };

  // Bucket 0: Exact binary content hash (100% accurate even when renamed, zero WAV/CBR false positives)
  for (const idxs of byHash.values()) {
    if (idxs.length < 2) continue;
    for (let k = 1; k < idxs.length; k++) {
      union(idxs[0], idxs[k], true);
    }
  }

  // Bucket 1: Identical byte size fallback for tracks without contentHash (session/legacy tracks)
  for (const idxs of bySize.values()) {
    if (idxs.length < 2) continue;
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        const i = idxs[a];
        const j = idxs[b];
        if (tracks[i].contentHash && tracks[j].contentHash && tracks[i].contentHash !== tracks[j].contentHash) {
          continue; // binary content differs — not an exact copy
        }
        const sameMeta = normTitles[i] && normTitles[i] === normTitles[j] && normArtists[i] === normArtists[j];
        const sameBase = strippedBases[i] && strippedBases[i] === strippedBases[j];
        if (sameMeta || sameBase) {
          union(i, j, true);
        }
      }
    }
  }

  // Bucket 2: Same track title (catches same song in different formats/bitrates)
  for (const idxs of byTitle.values()) {
    if (idxs.length < 2) continue;
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        const i = idxs[a];
        const j = idxs[b];
        const sameRealArtist = isRealArtist(normArtists[i]) && normArtists[i] === normArtists[j];
        if (sameRealArtist || closeDur(i, j, 2)) {
          const sameSize = (tracks[i].fileSize || 0) > 0 && tracks[i].fileSize === tracks[j].fileSize;
          union(i, j, sameSize);
        }
      }
    }
  }

  // Bucket 3: Copy-stripped filename base (catches "A.mp3" + "A 2.m4a" with matching duration,
  // while avoiding false positives on numbered tracks like "Track 2.mp3" vs "Track 3.mp3")
  for (const idxs of byBase.values()) {
    if (idxs.length < 2) continue;
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        const i = idxs[a];
        const j = idxs[b];
        const sameSize = (tracks[i].fileSize || 0) > 0 && tracks[i].fileSize === tracks[j].fileSize;
        if (sameSize) {
          union(i, j, true);
        } else {
          const iOrig = rawBases[i] === strippedBases[i];
          const jOrig = rawBases[j] === strippedBases[j];
          if ((iOrig !== jOrig) && closeDur(i, j, 1.5)) {
            union(i, j, false);
          }
        }
      }
    }
  }

  const comps = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let list = comps.get(r);
    if (!list) {
      list = [];
      comps.set(r, list);
    }
    list.push(i);
  }

  const groups = [];
  for (const [root, idxs] of comps.entries()) {
    if (idxs.length < 2) continue;
    const isExact = Boolean(exactFlags[root]);
    const members = idxs.map((i) => tracks[i]).sort((a, b) => {
      // Keep preferred "original" first: favorited -> no copy suffix -> earliest dateAdded
      if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) return a.isFavorite ? -1 : 1;
      const aCopy = hasCopySuffix(a.fileName || '');
      const bCopy = hasCopySuffix(b.fileName || '');
      if (aCopy !== bCopy) return aCopy ? 1 : -1;
      return (a.dateAdded || 0) - (b.dateAdded || 0);
    });
    const extraBytes = members.slice(1).reduce((s, t) => s + (t.fileSize || 0), 0);
    groups.push({
      id: members[0].id,
      reason: isExact ? 'exact-copy' : 'same-meta',
      reasonLabel: isExact ? 'Bản sao y hệt' : 'Cùng tên bài hát',
      tracks: members,
      extraCount: members.length - 1,
      extraBytes
    });
  }

  groups.sort((a, b) => {
    if (a.reason !== b.reason) return a.reason === 'exact-copy' ? -1 : 1;
    return b.extraBytes - a.extraBytes;
  });
  return groups;
}

function getDuplicateStats() {
  let extraCount = 0;
  let extraBytes = 0;
  for (const g of state.duplicateGroups) {
    extraCount += g.extraCount;
    extraBytes += g.extraBytes;
  }
  return {
    groupCount: state.duplicateGroups.length,
    extraCount,
    extraBytes
  };
}

function syncDuplicateWarningUI() {
  const { groupCount, extraCount, extraBytes } = getDuplicateStats();
  const banner = $('#dup-warning-banner');
  if (banner) {
    banner.hidden = groupCount === 0;
    if (groupCount > 0) {
      $('#dup-banner-title').textContent = `Cảnh báo: ${groupCount} nhóm nhạc trùng (${extraCount} bản sao)`;
      $('#dup-banner-sub').textContent = extraBytes > 0
        ? `Dư khoảng ${formatBytes(extraBytes)} • Chạm để xem danh sách bài trùng`
        : 'Chạm để xem danh sách bài trùng và chọn xóa';
    }
  }
  const settingsDesc = $('#settings-dup-summary');
  if (settingsDesc) {
    settingsDesc.textContent = groupCount > 0
      ? `Phát hiện ${groupCount} nhóm trùng (${extraCount} bản sao • ${formatBytes(extraBytes)})`
      : 'Không có bài hát trùng lặp';
  }
}

function renderDuplicatesSheet() {
  const listEl = $('#dup-groups-list');
  const sumEl = $('#dup-sheet-summary');
  const footerEl = $('#dup-sheet-footer');
  const { groupCount, extraCount, extraBytes } = getDuplicateStats();

  if (groupCount === 0) {
    sumEl.textContent = 'Thư viện sạch sẽ — không phát hiện bài hát trùng lặp nào.';
    listEl.innerHTML = '';
    footerEl.hidden = true;
    return;
  }

  sumEl.textContent = `Phát hiện ${groupCount} nhóm trùng (${extraCount} bản sao dư • có thể giải phóng ${formatBytes(extraBytes)}). Bạn có thể phát thử hoặc xóa từng bản bên dưới.`;
  footerEl.hidden = false;

  listEl.innerHTML = state.duplicateGroups.map((g) => {
    const rows = g.tracks.map((t, idx) => {
      const isOrig = idx === 0;
      const metaLine = `${escapeHtml(t.artist)} • ${formatBytes(t.fileSize || 0)} • ${formatTime(t.duration)}`;
      return `
        <li class="dup-item">
          <div class="dup-item-cover">${renderCoverHTML(t)}</div>
          <div class="dup-item-info">
            <div class="dup-item-top">
              <span class="dup-item-file" title="${escapeHtml(t.fileName || t.title)}">${escapeHtml(t.fileName || t.title)}</span>
              <span class="dup-tag ${isOrig ? 'dup-tag--orig' : 'dup-tag--copy'}">${isOrig ? 'Bản gốc' : 'Bản trùng'}</span>
            </div>
            <span class="dup-item-meta">${metaLine}</span>
          </div>
          <div class="dup-item-actions">
            <button type="button" class="icon-btn icon-btn--xs" data-dup-play="${t.id}" aria-label="Phát thử ${escapeHtml(t.fileName || t.title)}">
              <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">${ICON_PLAY}</svg>
            </button>
            <button type="button" class="icon-btn icon-btn--xs dup-del-btn" data-dup-delete="${t.id}" aria-label="Xóa ${escapeHtml(t.fileName || t.title)}">
              <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
                <path d="M10 11v6M14 11v6"/>
              </svg>
            </button>
          </div>
        </li>
      `;
    }).join('');

    return `
      <div class="dup-group-card">
        <div class="dup-group-head">
          <p class="dup-group-title">${escapeHtml(g.tracks[0].title)} (${g.tracks.length} tệp)</p>
          <span class="dup-reason-pill">${escapeHtml(g.reasonLabel)}</span>
        </div>
        <ul class="dup-item-list" role="list">${rows}</ul>
      </div>
    `;
  }).join('');
}

async function removeTracksByIds(trackIds) {
  const uniqueIds = Array.from(new Set(trackIds || [])).filter((id) => state.trackMap.has(id));
  if (!uniqueIds.length) return 0;

  const curId = getCurrentTrack()?.id || null;
  let removedCurrent = false;

  for (const tid of uniqueIds) {
    const track = state.trackMap.get(tid);
    if (!track) continue;
    if (tid === curId) removedCurrent = true;
    await deleteTrack(tid);
    state.coverCache.delete(tid);
    evictSwAudioCache(tid);
  }

  clearPreloadedTracks();
  await loadLibraryData();

  if (removedCurrent) {
    engine.pause();
    if (state.queue.length) {
      await playAtQueueIndex(Math.min(Math.max(0, state.queueIndex), state.queue.length - 1), { autoPlay: false });
    } else {
      updateNowPlayingMeta(null);
      if ($('#now-playing-dialog').open) $('#now-playing-dialog').close();
    }
  }
  return uniqueIds.length;
}

function readViaFileReader(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsArrayBuffer(file);
  });
}

// Resilient file reader for iPhone Files / iCloud Drive (retries transient NotReadableError via FileReader)
async function readFileArrayBufferSafe(file) {
  try {
    return await file.arrayBuffer();
  } catch (firstErr) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      return await readViaFileReader(file);
    } catch {
      throw firstErr;
    }
  }
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return { importedCount: 0, duplicateCount: 0, failedCount: 0, newlyAdded: [] };

  if (state.isImporting) {
    showToast('Đang nhập tệp nhạc, vui lòng đợi hoàn tất...');
    return { importedCount: 0, duplicateCount: 0, failedCount: 0, newlyAdded: [] };
  }

  const audioFiles = files.filter(isAudioFile);
  const unsupportedCount = files.length - audioFiles.length;

  if (!audioFiles.length) {
    showToast('Không tìm thấy tệp nhạc hợp lệ (MP3, M4A, FLAC, WAV, OGG, AAC, OPUS)');
    return { importedCount: 0, duplicateCount: 0, failedCount: 0, newlyAdded: [] };
  }

  state.isImporting = true;
  const progWrap = $('#import-progress');
  const progText = $('#import-progress-text');
  const progCount = $('#import-progress-count');
  const progBar = $('#import-progress-bar');

  // Build exact-file lookup set (same NFC filename + same byte size) so re-selecting
  // an existing folder skips identical files in 0ms, while renamed copies (e.g. "A 2.mp3")
  // are still imported and flagged via the Duplicate Warning banner & list!
  const existingFileKeys = new Set();
  for (const t of state.tracks) {
    const fk = makeFileDupKey(t.fileName, t.fileSize);
    if (fk) existingFileKeys.add(fk);
  }

  let importedCount = 0;
  let duplicateCount = 0;
  let failedCount = 0;
  let quotaExceeded = false;
  let readErrorCount = 0;
  const newlyAdded = [];
  const ios = isIOSDevice();
  const batchBaseTs = Date.now();

  try {
    if (audioFiles.length) {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
      progWrap.hidden = false;
      progBar.max = audioFiles.length;
      progBar.value = 0;

      for (let i = 0; i < audioFiles.length; i++) {
        const file = audioFiles[i];
        progText.textContent = `Đang nhập: ${file.name}`;
        progCount.textContent = `${i + 1}/${audioFiles.length}`;

        // Tier 1 dedup: instant 0ms skip on matching NFC filename + byte size (before reading file!)
        const fileKey = makeFileDupKey(file.name, file.size);
        if (fileKey && existingFileKeys.has(fileKey)) {
          duplicateCount++;
          progBar.value = i + 1;
          continue;
        }

        if (quotaExceeded) {
          failedCount++;
          progBar.value = i + 1;
          continue;
        }

        let buffer = null;
        try {
          buffer = await readFileArrayBufferSafe(file);
          if (!buffer || buffer.byteLength === 0) {
            const emptyErr = new Error('Tệp rỗng hoặc chưa tải từ iCloud về máy');
            emptyErr.name = 'NotReadableError';
            throw emptyErr;
          }
          const actualSize = file.size || buffer.byteLength;
          const resolvedFileKey = makeFileDupKey(file.name, actualSize);
          if (resolvedFileKey && existingFileKeys.has(resolvedFileKey)) {
            duplicateCount++;
            buffer = null;
            progBar.value = i + 1;
            continue;
          }

          const meta = await extractTrackMetadata(file, buffer);
          const contentHash = computeAudioContentHash(buffer);

          const trackRecord = {
            id: makeId('trk'),
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            year: meta.year,
            duration: meta.duration,
            mimeType: file.type || guessMimeType(file.name),
            fileName: file.name,
            fileSize: actualSize,
            contentHash,
            dateAdded: batchBaseTs + i,
            playCount: 0,
            lastPlayedAt: null,
            isFavorite: false,
            hasCover: Boolean(meta.coverDataUrl),
            coverThumb: meta.coverThumb || null,
            accentColor: meta.accentColor
          };

          await addTrack(trackRecord, buffer, trackRecord.mimeType, meta.coverDataUrl);

          if (resolvedFileKey) existingFileKeys.add(resolvedFileKey);
          newlyAdded.push(trackRecord);
          importedCount++;
        } catch (err) {
          failedCount++;
          const errName = err?.name || '';
          if (errName === 'QuotaExceededError') {
            quotaExceeded = true;
          } else if (errName === 'NotReadableError' || errName === 'SecurityError') {
            readErrorCount++;
          }
          console.error('Import error:', file.name, err);
        } finally {
          buffer = null; // release ArrayBuffer reference immediately for iOS WebKit GC
        }

        progBar.value = i + 1;
        if (i + 1 < audioFiles.length) {
          // Give iOS WebKit GC a brief breather every 5 files during large folder imports (e.g. 36+ tracks)
          if (ios && (i + 1) % 5 === 0) {
            await new Promise((r) => setTimeout(r, 30));
          } else {
            await yieldToMain();
          }
        }
      }
      progWrap.hidden = true;
    }

    await loadLibraryData();

    // Check if any newly imported tracks triggered duplicate-warning groups (e.g. copied file "A 2")
    const newlyAddedIds = new Set(newlyAdded.map((t) => t.id));
    let warnedDupCount = 0;
    if (newlyAddedIds.size > 0 && state.duplicateGroups.length > 0) {
      for (const g of state.duplicateGroups) {
        const addedInGroup = g.tracks.filter((t) => newlyAddedIds.has(t.id)).length;
        if (addedInGroup > 0) {
          warnedDupCount += Math.min(addedInGroup, g.extraCount);
        }
      }
    }

    // Build accurate, transparent summary toast
    const parts = [];
    if (importedCount > 0) {
      parts.push(`Đã thêm ${importedCount} bài mới`);
    }
    if (duplicateCount > 0) {
      parts.push(importedCount > 0
        ? `bỏ qua ${duplicateCount} tệp đã có`
        : `Tất cả ${duplicateCount} tệp đã có sẵn`);
    }
    if (warnedDupCount > 0) {
      parts.push(`cảnh báo ${warnedDupCount} bản trùng (bấm Xem để kiểm tra)`);
    }
    if (quotaExceeded) {
      parts.push(`đầy bộ nhớ (${failedCount} bài chưa lưu — hãy dọn bớt nhạc hoặc kiểm tra bộ nhớ máy)`);
    } else if (failedCount > 0) {
      parts.push(readErrorCount > 0
        ? `${failedCount} tệp lỗi đọc (hãy tải từ iCloud về máy trước)`
        : `${failedCount} tệp bị lỗi`);
    }
    if (unsupportedCount > 0) {
      parts.push(`${unsupportedCount} tệp không hỗ trợ`);
    }
    if (parts.length) {
      const hasDetail = duplicateCount > 0 || warnedDupCount > 0 || failedCount > 0 || unsupportedCount > 0;
      showToast(parts.join(' • '), hasDetail ? 4800 : 2600);
    }

    // If nothing is currently loaded, load first newly added track into Mini Player
    if (newlyAdded.length && !getCurrentTrack()) {
      const ids = state.tracks.map((t) => t.id);
      const startIdx = Math.max(0, ids.indexOf(newlyAdded[0].id));
      await startQueue(ids, startIdx, 'Thư viện', { autoPlay: false });
    }

    return { importedCount, duplicateCount, failedCount, newlyAdded };
  } finally {
    progWrap.hidden = true;
    state.isImporting = false;
  }
}

function guessMimeType(fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const map = {
    mp3: 'audio/mpeg',
    mpeg: 'audio/mpeg',
    mpga: 'audio/mpeg',
    mp2: 'audio/mpeg',
    m4a: 'audio/mp4',
    m4b: 'audio/mp4',
    m4r: 'audio/mp4',
    mp4: 'audio/mp4',
    alac: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/opus',
    webm: 'audio/webm',
    weba: 'audio/webm',
    caf: 'audio/x-caf',
    aif: 'audio/aiff',
    aiff: 'audio/aiff',
    aifc: 'audio/aiff',
    amr: 'audio/amr',
    '3gp': 'audio/3gpp',
    mka: 'audio/x-matroska',
    wma: 'audio/x-ms-wma'
  };
  return map[ext] || 'audio/mpeg';
}

// Queue & Playback Control
function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function startQueue(trackIds, startIndex = 0, sourceLabel = 'Thư viện', { autoPlay = true, forceShuffle = null, startAt = 0 } = {}) {
  const validIds = trackIds.filter((id) => state.trackMap.has(id));
  if (!validIds.length) {
    showToast('Danh sách hiện chưa có bài hát nào');
    return;
  }

  state.queueSourceLabel = sourceLabel;
  state.originalQueue = [...validIds];

  if (forceShuffle === true) {
    state.shuffle = true;
    setSetting('shuffle', true).catch(() => {});
    state.queue = shuffleArray(validIds);
    state.queueIndex = 0;
  } else if (state.shuffle) {
    const chosenId = validIds[Math.max(0, Math.min(startIndex, validIds.length - 1))];
    const rest = shuffleArray(validIds.filter((id) => id !== chosenId));
    state.queue = [chosenId, ...rest];
    state.queueIndex = 0;
  } else {
    state.queue = [...validIds];
    state.queueIndex = Math.max(0, Math.min(startIndex, validIds.length - 1));
  }

  updateTransportButtons();
  await playAtQueueIndex(state.queueIndex, { autoPlay, startAt });
}

function canUseSwAudio() {
  return state.swAudioReady && Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
}

function getSwAudioUrl(trackId) {
  return `./offline-audio/${encodeURIComponent(trackId)}`;
}

function evictSwAudioCache(trackId = null) {
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'EVICT_AUDIO_CACHE', trackId });
  }
}

function warmSwAudioCache(trackIds) {
  if (canUseSwAudio() && Array.isArray(trackIds) && trackIds.length) {
    navigator.serviceWorker.controller.postMessage({ type: 'WARM_AUDIO_CACHE', trackIds });
  }
}

function warmSwAdjacentNow() {
  if (!canUseSwAudio() || state.queue.length < 1 || state.queueIndex < 0) return;
  const curId = state.queue[state.queueIndex];
  const ids = [curId];
  if (state.queue.length >= 2) {
    const nextId = state.queue[(state.queueIndex + 1) % state.queue.length];
    if (nextId && nextId !== curId) ids.push(nextId);
  }
  const swIds = ids.filter((id) => state.trackMap.has(id));
  if (swIds.length) warmSwAudioCache(swIds);
}

function stopSwKeepalive() {
  if (state.swKeepaliveTimer) {
    clearInterval(state.swKeepaliveTimer);
    state.swKeepaliveTimer = null;
  }
}

function startSwKeepalive() {
  stopSwKeepalive();
  if (!canUseSwAudio()) return;
  state.swKeepaliveTimer = setInterval(() => {
    if (!engine.isPlaying || !canUseSwAudio()) {
      stopSwKeepalive();
      return;
    }
    try {
      navigator.serviceWorker.controller.postMessage({ type: 'KEEPALIVE_AUDIO' });
    } catch {}
  }, 20000);
}

function clearPreloadedTracks(keepIds = null) {
  const keepSet = keepIds ? new Set(keepIds) : null;
  for (const [id, item] of state.preloadedTracks.entries()) {
    if (keepSet && keepSet.has(id)) continue;
    if (item?.objectUrl && item.objectUrl !== engine.currentObjectUrl) {
      URL.revokeObjectURL(item.objectUrl);
    }
    state.preloadedTracks.delete(id);
  }
}

// Pre-warm current + next track in SW RAM (<=28MB budget) without duplicating 50MB+ of audio Blobs
// inside WebContent RAM — drastically lowers background memory pressure against iOS Jetsam kills.
async function preloadAdjacentTracks() {
  if (state.queue.length < 1 || state.queueIndex < 0) return;
  const curId = state.queue[state.queueIndex];
  const nextId = state.queue.length >= 2
    ? state.queue[(state.queueIndex + 1) % state.queue.length]
    : null;
  const swActive = canUseSwAudio();

  if (swActive) {
    const swWarmIds = [curId, nextId].filter((id) => id && state.trackMap.has(id));
    if (swWarmIds.length) warmSwAudioCache(swWarmIds);
    // Keep WebContent RAM lean when SW HTTP 206 streaming is active
    clearPreloadedTracks();
    if (nextId && nextId !== curId) {
      const nextTrackObj = state.trackMap.get(nextId);
      if (nextTrackObj) await getFullCoverUrl(nextTrackObj);
    }
    return;
  }

  // Fallback when SW is unavailable (e.g. HTTP LAN IP): keep only 1 next Blob URL (<=20MB)
  if (!nextId || nextId === curId) {
    clearPreloadedTracks();
    return;
  }
  clearPreloadedTracks([nextId]);
  const nextTrackObj = state.trackMap.get(nextId);
  if (!nextTrackObj) return;
  const coverUrl = await getFullCoverUrl(nextTrackObj);
  if (state.preloadedTracks.has(nextId)) return;
  if ((nextTrackObj.fileSize || 0) > 20 * 1024 * 1024) return;

  const blob = await getTrackAudioBlob(nextId).catch(() => null);
  if (!blob || state.preloadedTracks.has(nextId)) return;
  const nowNext = state.queue[(state.queueIndex + 1) % state.queue.length];
  if (nextId !== nowNext) return;

  state.preloadedTracks.set(nextId, {
    objectUrl: URL.createObjectURL(blob),
    coverUrl
  });
}

function scheduleTrackPersist(track, startAt, shouldCountPlay) {
  if (state.trackPersistTimer) clearTimeout(state.trackPersistTimer);
  const trackId = track.id;
  const queueSnapshot = state.queue.slice(0, 200);
  state.trackPersistTimer = setTimeout(async () => {
    state.trackPersistTimer = null;
    // Single batched IndexedDB transaction — avoids write-lock contention during Lock Screen switches
    setSettings([
      ['lastTrackId', trackId],
      ['lastQueueIds', queueSnapshot],
      ['lastPosition', startAt]
    ]).catch(() => {});

    if (!shouldCountPlay) return;
    const curObj = state.trackMap.get(trackId);
    if (!curObj) return;
    const updated = await updateTrackMeta(trackId, {
      playCount: (curObj.playCount || 0) + 1,
      lastPlayedAt: Date.now()
    }).catch(() => null);
    if (updated) {
      state.trackMap.set(trackId, updated);
      const idx = state.tracks.findIndex((t) => t.id === trackId);
      if (idx >= 0) state.tracks[idx] = updated;
      state.dirtyViews.playlists = true;
      if (state.sortBy === 'plays-desc') state.dirtyViews.library = true;
      if (!document.hidden && state.activeTab === 'playlists') renderSmartPlaylistCounts();
    }
  }, 1200);
}

function syncForegroundTrackUI() {
  const track = getCurrentTrack();
  if (!track) return;
  document.documentElement.style.setProperty('--track-accent', track.accentColor || '#ff3b8d');
  updateNowPlayingMeta(track);
  renderTrackListsHighlight();
  if ($('#queue-dialog').open) renderQueueSheet();
}

function ensureSavedDspActive() {
  if (state.dspEnabled && !engine.dspActive) {
    engine.enableDSP();
    syncEqualizerUI();
    syncVolumeUI();
  }
}

async function playAtQueueIndex(index, { autoPlay = true, startAt = 0 } = {}) {
  if (autoPlay) {
    ensureSavedDspActive();
  }
  if (index < 0 || index >= state.queue.length) return;
  state.queueIndex = index;
  const track = getCurrentTrack();
  if (!track) return;

  // Determine if we can start synchronously (ZERO await before audio.play() — essential for iOS Lock Screen!)
  const preloaded = state.preloadedTracks.get(track.id) || null;
  const useSw = canUseSwAudio();
  if (preloaded && !useSw) {
    state.preloadedTracks.delete(track.id);
  }

  const cachedCover = preloaded?.coverUrl || state.coverCache.get(track.id) || null;
  let playPromise = null;

  if (useSw) {
    playPromise = engine.loadTrackUrl(track, getSwAudioUrl(track.id), {
      autoPlay,
      startAt,
      artworkUrl: cachedCover,
      isBlob: false
    });
  } else if (preloaded) {
    playPromise = engine.loadTrackUrl(track, preloaded.objectUrl, {
      autoPlay,
      startAt,
      artworkUrl: cachedCover,
      isBlob: true
    });
  } else if (autoPlay) {
    // Only use muted silent-WAV unlock when an async IndexedDB read is genuinely required
    engine.unlock();
  }

  // Synchronously record track start position in localStorage & warm SW 2-track RAM cache
  saveQuickPosition(track.id, startAt);
  warmSwAdjacentNow();

  // Defer IndexedDB writes (batched into 1 tx after 1.2s) so SQLite never stalls audio loading
  scheduleTrackPersist(track, startAt, autoPlay);

  if (document.hidden) {
    // Screen is locked: skip heavy foreground DOM updates and sync cleanly upon unlock
    state.bgPendingUiSync = true;
  } else {
    state.bgPendingUiSync = false;
    document.documentElement.style.setProperty('--track-accent', track.accentColor || '#ff3b8d');
    updateNowPlayingMeta(track, cachedCover ?? undefined);
    renderTrackListsHighlight();
    if ($('#queue-dialog').open) renderQueueSheet();
  }

  if (playPromise) {
    // Pre-warm adjacent covers & Blob fallbacks in parallel (don't block behind playPromise)
    preloadAdjacentTracks().catch(() => {});
    // Playback already kicked off synchronously; fetch full cover in parallel if not cached yet
    if (track.hasCover && !cachedCover) {
      getFullCoverUrl(track).then((url) => {
        if (url && getCurrentTrack()?.id === track.id) {
          if (!document.hidden) updateNowPlayingMeta(track, url);
          engine.setArtwork(track, url);
        }
      });
    }
    await playPromise;
  } else {
    // Cold first load when neither SW nor preloaded blob is available yet
    const [blob, coverUrl] = await Promise.all([
      getTrackAudioBlob(track.id),
      getFullCoverUrl(track)
    ]);
    if (!blob) {
      showToast('Không tìm thấy dữ liệu âm thanh của bài này');
      return;
    }
    if (getCurrentTrack()?.id !== track.id) return;
    if (!document.hidden) updateNowPlayingMeta(track, coverUrl);
    await engine.loadTrack(track, blob, { autoPlay, startAt, artworkUrl: coverUrl });
    preloadAdjacentTracks().catch(() => {});
  }
}

async function nextTrack(fromEnded = false) {
  if (!state.queue.length) return;
  if (fromEnded && state.repeat === 'one') {
    engine.seek(0);
    await engine.play();
    return;
  }

  let nextIdx = state.queueIndex + 1;
  if (nextIdx >= state.queue.length) {
    if (state.repeat === 'all' || !fromEnded) {
      nextIdx = 0;
    } else {
      engine.pause();
      return;
    }
  }
  await playAtQueueIndex(nextIdx, { autoPlay: true });
}

async function prevTrack({ force = false } = {}) {
  if (!state.queue.length) return;
  if (!force && engine.currentTime > 3) {
    engine.seek(0);
    const cur = getCurrentTrack();
    if (cur) saveQuickPosition(cur.id, 0);
    return;
  }
  let prevIdx = state.queueIndex - 1;
  if (prevIdx < 0) {
    prevIdx = state.queue.length - 1;
  }
  await playAtQueueIndex(prevIdx, { autoPlay: true });
}

function toggleShuffle() {
  state.shuffle = !state.shuffle;
  setSetting('shuffle', state.shuffle).catch(() => {});

  const currentId = state.queue[state.queueIndex];
  if (state.queue.length > 1 && currentId) {
    if (state.shuffle) {
      const rest = shuffleArray(state.originalQueue.filter((id) => id !== currentId));
      state.queue = [currentId, ...rest];
      state.queueIndex = 0;
    } else {
      state.queue = [...state.originalQueue];
      state.queueIndex = Math.max(0, state.queue.indexOf(currentId));
    }
  }
  updateTransportButtons();
  renderQueueSheet();
  preloadAdjacentTracks().catch(() => {});
  showToast(state.shuffle ? 'Đã bật trộn bài' : 'Đã tắt trộn bài');
}

function cycleRepeat() {
  const order = ['off', 'all', 'one'];
  state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
  engine.setNativeLoop(state.repeat === 'one');
  setSetting('repeat', state.repeat).catch(() => {});
  updateTransportButtons();
  const labels = { off: 'Lặp lại: Tắt', all: 'Lặp lại: Toàn bộ danh sách', one: 'Lặp lại: 1 bài' };
  showToast(labels[state.repeat]);
}

function markAllViewsDirty() {
  state.dirtyViews.library = true;
  state.dirtyViews.browse = true;
  state.dirtyViews.playlists = true;
}

// View Navigation & Rendering
function switchTab(tabName) {
  const prevTab = state.activeTab;
  state.activeTab = tabName;
  state.detailContext = null;
  closeMiniQuickTray();

  // Release any large downloaded Blob from RAM once the user leaves the Download tab
  if (prevTab === 'download' && tabName !== 'download' && state.pendingDownloadedFile) {
    state.pendingDownloadedFile = null;
    const readyEl = $('#dl-ready-actions');
    if (readyEl) readyEl.hidden = true;
  }

  for (const panel of $$('.view-panel')) {
    panel.hidden = panel.dataset.view !== tabName;
  }
  for (const btn of $$('.tab-item')) {
    const active = btn.dataset.nav === tabName;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  $('#btn-back-detail').hidden = true;
  const titles = {
    library: 'Thư viện',
    browse: 'Album & Nghệ sĩ',
    playlists: 'Playlist',
    download: 'Tải nhạc',
    settings: 'Cài đặt'
  };
  $('#view-title').textContent = titles[tabName] || 'Aura Music';
  document.title = `${titles[tabName] || 'Aura Music'} | Aura Music`;

  // Only rebuild DOM when that tab's underlying data actually changed
  if (tabName === 'library' && state.dirtyViews.library) renderLibraryView();
  if (tabName === 'browse' && state.dirtyViews.browse) renderBrowseView();
  if (tabName === 'playlists' && state.dirtyViews.playlists) renderPlaylistsView();
  if (tabName === 'download') {
    syncSavePathUI();
    syncDlFormatUI();
    if (state.dirtyViews.download) renderDownloadHistory();
  }
  if (tabName === 'settings') {
    updateStorageDisplay();
    syncSavePathUI();
  }
  $('#main-content').scrollTop = 0;
}

function openDetailView(context) {
  state.detailContext = context;
  for (const panel of $$('.view-panel')) {
    panel.hidden = panel.dataset.view !== 'detail';
  }
  $('#btn-back-detail').hidden = false;
  $('#view-title').textContent = context.title;
  document.title = `${context.title} | Aura Music`;
  renderDetailView();
  $('#main-content').scrollTop = 0;
}

function getFilteredSortedLibrary() {
  const q = state.searchQuery.trim().toLowerCase();
  let list = state.tracks.filter((t) => {
    if (state.filterFavOnly && !t.isFavorite) return false;
    if (!q) return true;
    return (
      (t.title || '').toLowerCase().includes(q) ||
      (t.artist || '').toLowerCase().includes(q) ||
      (t.album || '').toLowerCase().includes(q)
    );
  });

  switch (state.sortBy) {
    case 'title-asc':
      list.sort((a, b) => viCollator.compare(a.title || '', b.title || ''));
      break;
    case 'artist-asc':
      list.sort((a, b) => viCollator.compare(a.artist || '', b.artist || ''));
      break;
    case 'duration-desc':
      list.sort((a, b) => (b.duration || 0) - (a.duration || 0));
      break;
    case 'plays-desc':
      list.sort((a, b) => (b.playCount || 0) - (a.playCount || 0));
      break;
    default:
      list.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  }
  return list;
}

function buildTrackItemHTML(track, index, contextKey) {
  const cur = getCurrentTrack();
  const isCurrent = cur && cur.id === track.id;
  const isPaused = isCurrent && !engine.isPlaying;
  return `
    <li class="track-item ${isCurrent ? 'is-current' : ''} ${isPaused ? 'is-paused' : ''}" data-track-id="${track.id}">
      <button type="button" class="track-main-btn" data-play-index="${index}" data-play-context="${contextKey}">
        <div class="track-cover">
          ${renderCoverHTML(track)}
          ${isCurrent ? '<div class="playing-eq-overlay" aria-hidden="true"><span></span><span></span><span></span></div>' : ''}
        </div>
        <div class="track-text">
          <span class="track-title">${escapeHtml(track.title)}</span>
          <span class="track-sub">${escapeHtml(track.artist)} • ${formatTime(track.duration)}</span>
        </div>
      </button>
      <div class="track-actions">
        <button type="button" class="icon-btn icon-btn--sm fav-btn ${track.isFavorite ? 'is-fav' : ''}" data-fav-id="${track.id}" aria-label="${track.isFavorite ? 'Bỏ yêu thích' : 'Yêu thích'} ${escapeHtml(track.title)}" aria-pressed="${track.isFavorite ? 'true' : 'false'}">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">${ICON_HEART}</svg>
        </button>
        <button type="button" class="icon-btn icon-btn--sm" data-menu-id="${track.id}" aria-label="Tùy chọn cho ${escapeHtml(track.title)}">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            <circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/>
          </svg>
        </button>
      </div>
    </li>
  `;
}

function renderLibraryView() {
  state.dirtyViews.library = false;
  const list = getFilteredSortedLibrary();
  const listEl = $('#library-track-list');
  const emptyEl = $('#library-empty');

  $('#library-count').textContent = `${list.length} bài hát`;
  $('#btn-play-all').disabled = list.length === 0;
  $('#btn-shuffle-all').disabled = list.length === 0;

  if (state.tracks.length === 0) {
    emptyEl.hidden = false;
    listEl.innerHTML = '';
    return;
  }

  emptyEl.hidden = true;
  if (list.length === 0) {
    listEl.innerHTML = `<li class="empty-state"><p>Không có bài hát nào khớp với bộ lọc hiện tại.</p></li>`;
    return;
  }

  listEl.innerHTML = list.map((t, i) => buildTrackItemHTML(t, i, 'library')).join('');
}

function renderBrowseView() {
  state.dirtyViews.browse = false;
  const albumsMap = new Map();
  const artistsMap = new Map();

  for (const t of state.tracks) {
    const albumName = t.album || 'Thư viện cá nhân';
    if (!albumsMap.has(albumName)) {
      albumsMap.set(albumName, { name: albumName, artist: t.artist, coverTrack: t, tracks: [] });
    }
    const al = albumsMap.get(albumName);
    al.tracks.push(t);
    if (!al.coverTrack.coverThumb && t.coverThumb) al.coverTrack = t;

    const artistName = t.artist || 'Nghệ sĩ chưa rõ';
    if (!artistsMap.has(artistName)) {
      artistsMap.set(artistName, { name: artistName, coverTrack: t, tracks: [] });
    }
    const ar = artistsMap.get(artistName);
    ar.tracks.push(t);
    if (!ar.coverTrack.coverThumb && t.coverThumb) ar.coverTrack = t;
  }

  const albumsGrid = $('#browse-albums-grid');
  const artistsList = $('#browse-artists-list');

  if (albumsMap.size === 0) {
    albumsGrid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;"><p>Chưa có album nào. Hãy thêm tệp nhạc từ thư viện.</p></div>`;
  } else {
    albumsGrid.innerHTML = Array.from(albumsMap.values())
      .sort((a, b) => viCollator.compare(a.name, b.name))
      .map((al) => `
        <button type="button" class="album-card" data-open-album="${escapeHtml(al.name)}">
          <div class="album-card-art">${renderCoverHTML(al.coverTrack, al.name)}</div>
          <span class="album-card-title">${escapeHtml(al.name)}</span>
          <span class="album-card-sub">${escapeHtml(al.artist)} • ${al.tracks.length} bài</span>
        </button>
      `).join('');
  }

  if (artistsMap.size === 0) {
    artistsList.innerHTML = `<li class="empty-state"><p>Chưa có nghệ sĩ nào.</p></li>`;
  } else {
    artistsList.innerHTML = Array.from(artistsMap.values())
      .sort((a, b) => viCollator.compare(a.name, b.name))
      .map((ar) => {
        const pal = getFallbackPalette(ar.name);
        const totalDur = ar.tracks.reduce((s, x) => s + (x.duration || 0), 0);
        const avatar = ar.coverTrack.coverThumb
          ? `<img src="${ar.coverTrack.coverThumb}" alt="" loading="lazy" decoding="async">`
          : escapeHtml((ar.name[0] || '♪').toUpperCase());
        return `
          <li class="group-row">
            <button type="button" class="group-row-btn" data-open-artist="${escapeHtml(ar.name)}">
              <div class="artist-avatar" style="background: linear-gradient(135deg, ${pal.bg1}, ${pal.accent});">${avatar}</div>
              <div class="track-text">
                <span class="track-title">${escapeHtml(ar.name)}</span>
                <span class="track-sub">${ar.tracks.length} bài hát • ${formatTime(totalDur)}</span>
              </div>
            </button>
          </li>
        `;
      }).join('');
  }

  albumsGrid.hidden = state.browseSubTab !== 'albums';
  artistsList.hidden = state.browseSubTab !== 'artists';
}

function getSmartPlaylistTracks(key) {
  if (key === 'favorites') {
    return state.tracks.filter((t) => t.isFavorite);
  }
  if (key === 'recent') {
    return state.tracks
      .filter((t) => t.lastPlayedAt)
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
      .slice(0, 50);
  }
  if (key === 'most-played') {
    return state.tracks
      .filter((t) => (t.playCount || 0) > 0)
      .sort((a, b) => b.playCount - a.playCount)
      .slice(0, 50);
  }
  return [];
}

function renderSmartPlaylistCounts() {
  let favCount = 0;
  let recentCount = 0;
  let topCount = 0;
  for (const t of state.tracks) {
    if (t.isFavorite) favCount++;
    if (t.lastPlayedAt) recentCount++;
    if ((t.playCount || 0) > 0) topCount++;
  }
  $('#smart-count-fav').textContent = `${favCount} bài`;
  $('#smart-count-recent').textContent = `${Math.min(50, recentCount)} bài`;
  $('#smart-count-top').textContent = `${Math.min(50, topCount)} bài`;
}

function renderPlaylistsView() {
  state.dirtyViews.playlists = false;
  renderSmartPlaylistCounts();
  const listEl = $('#custom-playlists-list');
  if (!state.playlists.length) {
    listEl.innerHTML = `<li class="empty-state"><p>Chưa có playlist cá nhân nào. Nhấn <strong>Tạo mới</strong> để gom các bài hát yêu thích của bạn.</p></li>`;
    return;
  }

  listEl.innerHTML = state.playlists.map((pl) => {
    const validTracks = (pl.trackIds || []).map((id) => state.trackMap.get(id)).filter(Boolean);
    const coverTrack = validTracks.find((t) => t.coverThumb) || validTracks[0];
    return `
      <li class="group-row">
        <button type="button" class="group-row-btn" data-open-playlist="${pl.id}">
          <div class="track-cover">${renderCoverHTML(coverTrack, pl.name)}</div>
          <div class="track-text">
            <span class="track-title">${escapeHtml(pl.name)}</span>
            <span class="track-sub">${validTracks.length} bài hát</span>
          </div>
        </button>
        <button type="button" class="icon-btn icon-btn--sm" data-delete-playlist="${pl.id}" aria-label="Xóa playlist ${escapeHtml(pl.name)}">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>
          </svg>
        </button>
      </li>
    `;
  }).join('');
}

function getDetailTracks() {
  const ctx = state.detailContext;
  if (!ctx) return [];
  if (ctx.type === 'album') {
    return state.tracks.filter((t) => (t.album || 'Thư viện cá nhân') === ctx.key);
  }
  if (ctx.type === 'artist') {
    return state.tracks.filter((t) => (t.artist || 'Nghệ sĩ chưa rõ') === ctx.key);
  }
  if (ctx.type === 'smart') {
    return getSmartPlaylistTracks(ctx.key);
  }
  if (ctx.type === 'playlist') {
    const pl = state.playlists.find((p) => p.id === ctx.key);
    if (!pl) return [];
    return (pl.trackIds || []).map((id) => state.trackMap.get(id)).filter(Boolean);
  }
  return [];
}

function renderDetailView() {
  const ctx = state.detailContext;
  if (!ctx) return;
  const tracks = getDetailTracks();
  const totalDur = tracks.reduce((s, t) => s + (t.duration || 0), 0);
  const coverTrack = tracks.find((t) => t.coverThumb) || tracks[0];

  const badgeLabels = {
    album: 'ALBUM',
    artist: 'NGHỆ SĨ',
    smart: 'DANH SÁCH THÔNG MINH',
    playlist: 'PLAYLIST CÁ NHÂN'
  };

  $('#detail-badge').textContent = badgeLabels[ctx.type] || 'DANH SÁCH';
  $('#detail-heading').textContent = ctx.title;
  $('#detail-subtitle').textContent = `${tracks.length} bài hát • ${formatTime(totalDur)}`;
  $('#detail-artwork').innerHTML = renderCoverHTML(coverTrack, ctx.title);

  const manageBtn = $('#btn-detail-manage');
  manageBtn.hidden = ctx.type !== 'playlist';

  const listEl = $('#detail-track-list');
  if (!tracks.length) {
    listEl.innerHTML = `<li class="empty-state"><p>Danh sách này chưa có bài hát nào.</p></li>`;
    return;
  }
  listEl.innerHTML = tracks.map((t, i) => buildTrackItemHTML(t, i, 'detail')).join('');
}

function renderTrackListsHighlight() {
  const cur = getCurrentTrack();
  const curId = cur ? cur.id : null;
  const isPlaying = engine.isPlaying;

  // O(1) update: only clear previously highlighted rows and mark the active track row(s)
  for (const item of document.querySelectorAll('.track-item.is-current')) {
    if (item.dataset.trackId !== curId) {
      item.classList.remove('is-current', 'is-paused');
      item.querySelector('.playing-eq-overlay')?.remove();
    }
  }

  if (!curId) return;
  const selector = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? `.track-item[data-track-id="${CSS.escape(curId)}"]`
    : `.track-item[data-track-id="${curId}"]`;

  for (const item of document.querySelectorAll(selector)) {
    item.classList.add('is-current');
    item.classList.toggle('is-paused', !isPlaying);
    const cover = item.querySelector('.track-cover');
    if (cover && !cover.querySelector('.playing-eq-overlay')) {
      const overlay = document.createElement('div');
      overlay.className = 'playing-eq-overlay';
      overlay.setAttribute('aria-hidden', 'true');
      overlay.innerHTML = '<span></span><span></span><span></span>';
      cover.appendChild(overlay);
    }
  }
}

// Mark all views dirty on data change; only the visible panel re-renders immediately
function renderAllViews() {
  markAllViewsDirty();
  if (state.detailContext) {
    renderDetailView();
    return;
  }
  if (state.activeTab === 'library') renderLibraryView();
  else if (state.activeTab === 'browse') renderBrowseView();
  else if (state.activeTab === 'playlists') renderPlaylistsView();
}

// Mini Player Long-Press Quick Actions Tray (SoundCloud-style unified capsule)
function openMiniQuickTray({ focusFirst = false } = {}) {
  const mini = $('#mini-player');
  const tray = $('#mini-quick-tray');
  const backdrop = $('#mini-quick-backdrop');
  if (!mini || mini.hidden || !tray || !backdrop) return;
  if (mini.classList.contains('is-expanded')) return;
  updateTransportButtons();
  tray.hidden = false;
  tray.setAttribute('aria-hidden', 'false');
  backdrop.hidden = false;
  // Force a frame so transition animates smoothly from collapsed state
  requestAnimationFrame(() => {
    if (!tray.hidden) mini.classList.add('is-expanded');
  });
  if (typeof navigator.vibrate === 'function') {
    try { navigator.vibrate(12); } catch {}
  }
  if (focusFirst) {
    setTimeout(() => tray.querySelector('.mini-quick-btn')?.focus(), 40);
  }
}

function closeMiniQuickTray({ restoreFocus = false } = {}) {
  const mini = $('#mini-player');
  const tray = $('#mini-quick-tray');
  const backdrop = $('#mini-quick-backdrop');
  if (!mini || !tray || !backdrop) return;
  if (!mini.classList.contains('is-expanded') && tray.hidden) return;
  mini.classList.remove('is-expanded');
  tray.setAttribute('aria-hidden', 'true');
  tray.hidden = true;
  backdrop.hidden = true;
  if (restoreFocus) {
    $('#btn-expand-player')?.focus();
  }
}

// Now Playing & Mini Player UI Updates
function updateNowPlayingMeta(track, fullCoverUrl = undefined) {
  const mini = $('#mini-player');
  if (!track) {
    closeMiniQuickTray();
    mini.hidden = true;
    document.body.classList.remove('has-mini-player');
    return;
  }

  mini.hidden = false;
  document.body.classList.add('has-mini-player');

  $('#mini-cover').innerHTML = renderCoverHTML(track);
  $('#mini-title').textContent = track.title;
  $('#mini-artist').textContent = track.artist;

  $('#np-source-name').textContent = state.queueSourceLabel;
  const full = fullCoverUrl !== undefined ? fullCoverUrl : state.coverCache.get(track.id) || null;
  const artFrame = $('#np-art-frame');
  const existingImg = artFrame.dataset.trackId === track.id ? artFrame.querySelector('img') : null;
  if (existingImg && (full || track.coverThumb)) {
    const nextSrc = full || track.coverThumb;
    if (existingImg.getAttribute('src') !== nextSrc) existingImg.src = nextSrc;
  } else {
    artFrame.dataset.trackId = track.id;
    artFrame.innerHTML = renderCoverHTML(track, 'aura', full);
  }
  if (fullCoverUrl === undefined && track.hasCover && !full) {
    getFullCoverUrl(track).then((url) => {
      if (url && getCurrentTrack()?.id === track.id) {
        const img = artFrame.querySelector('img');
        if (img && artFrame.dataset.trackId === track.id) {
          img.src = url;
        } else {
          artFrame.dataset.trackId = track.id;
          artFrame.innerHTML = renderCoverHTML(track, 'aura', url);
        }
        engine.setArtwork(track, url);
      }
    });
  }
  $('#np-title').textContent = track.title;
  $('#np-artist').textContent = `${track.artist}${track.album ? ` • ${track.album}` : ''}`;

  const favBtn = $('#btn-np-fav');
  favBtn.setAttribute('aria-pressed', track.isFavorite ? 'true' : 'false');
  favBtn.setAttribute('aria-label', track.isFavorite ? 'Bỏ yêu thích bài hát' : 'Yêu thích bài hát');
  const miniFavBtn = $('#btn-mini-fav');
  if (miniFavBtn) {
    miniFavBtn.setAttribute('aria-pressed', track.isFavorite ? 'true' : 'false');
    miniFavBtn.setAttribute('aria-label', track.isFavorite ? 'Bỏ yêu thích bài hát' : 'Yêu thích bài hát');
  }
  updateNowPlayingBadges();
}

function updatePlayStateUI() {
  if (document.hidden) return;
  const playing = engine.isPlaying;
  $('#mini-play-icon').innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  $('#np-play-icon').innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  $('#btn-mini-play')?.setAttribute('aria-label', playing ? 'Tạm dừng' : 'Phát nhạc');
  $('#btn-play-pause').setAttribute('aria-label', playing ? 'Tạm dừng' : 'Phát nhạc');
  $('#now-playing-dialog').classList.toggle('is-playing', playing);
  renderTrackListsHighlight();
}

function updateTransportButtons() {
  const shuf = $('#btn-shuffle');
  shuf.setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
  $('#btn-mini-shuffle')?.setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');

  const rep = $('#btn-repeat');
  rep.setAttribute('aria-pressed', state.repeat !== 'off' ? 'true' : 'false');
  const repLabels = { off: 'Chế độ lặp lại: Tắt', all: 'Chế độ lặp lại: Tất cả', one: 'Chế độ lặp lại: 1 bài' };
  rep.setAttribute('aria-label', repLabels[state.repeat]);
  $('#repeat-one-badge').hidden = state.repeat !== 'one';

  const miniRep = $('#btn-mini-repeat');
  if (miniRep) {
    miniRep.setAttribute('aria-pressed', state.repeat !== 'off' ? 'true' : 'false');
    miniRep.setAttribute('aria-label', repLabels[state.repeat]);
  }
  const miniRepBadge = $('#mini-repeat-one-badge');
  if (miniRepBadge) miniRepBadge.hidden = state.repeat !== 'one';
}

// Cached hot-path DOM refs (avoid repeated querySelector on 4Hz timeupdate)
const hotDom = {
  miniProgressFill: null,
  npDialog: null,
  npCurrentTime: null,
  npTotalTime: null,
  npSeek: null
};

function updateTimeUI(currentTime, duration, force = false) {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const cur = Math.min(dur || currentTime, Math.max(0, currentTime || 0));

  // Throttled synchronous position save via localStorage (zero IndexedDB write locks in background!)
  const now = Date.now();
  if (now - state.lastPositionSaveAt > 5000 && cur > 1) {
    state.lastPositionSaveAt = now;
    const curTrack = getCurrentTrack();
    if (curTrack) saveQuickPosition(curTrack.id, cur);
  }

  // Skip visual DOM work while page is hidden (saves CPU & battery in background playback)
  if (document.hidden && !force) return;

  const pct = dur > 0 ? cur / dur : 0;
  const miniFill = hotDom.miniProgressFill || (hotDom.miniProgressFill = $('#mini-progress-fill'));
  miniFill.style.transform = `scaleX(${pct})`;

  // Skip Now Playing DOM work while the full-screen player is closed
  const npDialog = hotDom.npDialog || (hotDom.npDialog = $('#now-playing-dialog'));
  if (!npDialog.open) return;

  const curSec = Math.floor(cur);
  const durSec = Math.floor(dur);
  if (force || curSec !== state.lastShownSec || durSec !== state.lastShownDur || state.showRemainingTime !== state.lastShownRemaining) {
    state.lastShownSec = curSec;
    state.lastShownDur = durSec;
    state.lastShownRemaining = state.showRemainingTime;
    const curStr = formatTime(cur);
    const durStr = formatTime(dur);
    (hotDom.npCurrentTime || (hotDom.npCurrentTime = $('#np-current-time'))).textContent = curStr;
    (hotDom.npTotalTime || (hotDom.npTotalTime = $('#np-total-time'))).textContent = state.showRemainingTime && dur > 0
      ? `-${formatTime(Math.max(0, dur - cur))}`
      : durStr;
    if (!state.isSeeking) {
      (hotDom.npSeek || (hotDom.npSeek = $('#np-seek'))).setAttribute('aria-valuetext', `${curStr} / ${durStr}`);
    }
  }

  if (!state.isSeeking) {
    const seek = hotDom.npSeek || (hotDom.npSeek = $('#np-seek'));
    seek.max = dur > 0 ? dur : 100;
    seek.value = dur > 0 ? cur : 0;
    syncRangeSlider(seek);
  }
}

function updateNowPlayingBadges() {
  const box = $('#np-badges');
  const badges = [];
  if (engine.playbackRate !== 1) {
    badges.push(`Tốc độ ${engine.playbackRate.toFixed(2).replace(/\.?0+$/, '')}x`);
  }
  const st = engine.getSleepTimerState();
  if (st.mode === 'countdown') {
    badges.push(`Hẹn giờ ${formatTime(st.remainingSec)}`);
  } else if (st.mode === 'end-of-track') {
    badges.push('Tắt sau bài này');
  }
  if (engine.loopA !== null) {
    const aStr = formatTime(engine.loopA);
    const bStr = engine.loopB !== null ? formatTime(engine.loopB) : '...';
    badges.push(`Lặp A–B: ${aStr} → ${bStr}`);
  }
  if ((engine.dspActive || state.dspEnabled) && engine.eqGains.some((g) => g !== 0)) {
    const label = EQ_PRESETS[engine.eqPreset]?.label || 'Tùy chỉnh';
    badges.push(`EQ: ${label}`);
  }

  const html = badges.length
    ? badges.map((b) => `<span class="np-badge-pill">${escapeHtml(b)}</span>`).join('')
    : '';
  if (html === state.lastBadgesHtml) return;
  state.lastBadgesHtml = html;
  box.hidden = !badges.length;
  box.innerHTML = html;
}

// Equalizer UI
function buildEqualizerUI() {
  const presetsEl = $('#eq-presets');
  presetsEl.innerHTML = Object.entries(EQ_PRESETS).map(([key, p]) => `
    <button type="button" class="chip-btn chip-btn--subtle" data-eq-preset="${key}">${escapeHtml(p.label)}</button>
  `).join('');

  const bandsEl = $('#eq-bands');
  bandsEl.innerHTML = EQ_BANDS.map((band, i) => `
    <div class="eq-band-row">
      <label for="eq-band-${i}" class="eq-band-label">
        <span>${band.label}</span>
        <small>${band.name}</small>
      </label>
      <input id="eq-band-${i}" type="range" class="range-slider" data-eq-index="${i}" min="-12" max="12" step="0.5" value="0">
      <span id="eq-val-${i}" class="eq-band-val">0 dB</span>
    </div>
  `).join('');

  syncEqualizerUI();
}

function syncEqualizerUI() {
  const dspOn = Boolean(engine.dspActive || state.dspEnabled);
  $('#dsp-toggle-settings').checked = dspOn;
  $('#dsp-toggle-eq').checked = dspOn;

  for (const btn of $$('[data-eq-preset]')) {
    btn.classList.toggle('is-active', btn.dataset.eqPreset === engine.eqPreset);
  }

  engine.eqGains.forEach((gain, i) => {
    const slider = $(`#eq-band-${i}`);
    const valEl = $(`#eq-val-${i}`);
    if (slider) {
      slider.value = gain;
      slider.setAttribute('aria-valuetext', `${gain > 0 ? '+' : ''}${gain} dB`);
      syncRangeSlider(slider);
    }
    if (valEl) {
      valEl.textContent = `${gain > 0 ? '+' : ''}${gain} dB`;
    }
  });

  const eqActive = dspOn && engine.eqGains.some((g) => g !== 0);
  $('#btn-dock-eq').classList.toggle('is-active', eqActive);
  const presetName = EQ_PRESETS[engine.eqPreset]?.label || 'Tùy chỉnh';
  $('#settings-eq-summary').textContent = dspOn
    ? `Đang bật • Chế độ: ${presetName}`
    : `Chế độ: ${presetName} (DSP đang tắt)`;
  updateNowPlayingBadges();
}

// Sleep Timer UI
function syncSleepTimerUI(force = false) {
  if (document.hidden && force !== true) return;
  const st = engine.getSleepTimerState();
  const box = $('#sleep-status-box');
  const dockBtn = $('#btn-dock-sleep');
  const dockLabel = $('#dock-sleep-label');
  const settingsDesc = $('#settings-sleep-summary');

  if (st.mode === 'countdown') {
    const formatted = formatTime(st.remainingSec);
    box.hidden = false;
    $('#sleep-status-text').textContent = `Tắt nhạc sau ${formatted}`;
    dockBtn.classList.add('is-active');
    dockLabel.textContent = formatted;
    settingsDesc.textContent = `Còn lại ${formatted}`;
  } else if (st.mode === 'end-of-track') {
    box.hidden = false;
    $('#sleep-status-text').textContent = 'Sẽ dừng sau khi hết bài hiện tại';
    dockBtn.classList.add('is-active');
    dockLabel.textContent = 'Hết bài';
    settingsDesc.textContent = 'Dừng sau bài hiện tại';
  } else {
    box.hidden = true;
    dockBtn.classList.remove('is-active');
    dockLabel.textContent = 'Hẹn giờ';
    settingsDesc.textContent = 'Đang tắt';
  }
  updateNowPlayingBadges();
}

// Speed & A-B Loop UI
function syncSpeedAndABUI() {
  const r = engine.playbackRate;
  const label = `${r.toFixed(2).replace(/\.?0+$/, '')}x`;
  $('#dock-speed-label').textContent = label;
  $('#speed-value-display').textContent = `${r.toFixed(2)}x`;
  $('#btn-dock-speed').classList.toggle('is-active', r !== 1 || engine.loopA !== null);

  const slider = $('#speed-slider');
  slider.value = r;
  slider.setAttribute('aria-valuetext', label);
  syncRangeSlider(slider);

  for (const btn of $$('[data-speed]')) {
    btn.classList.toggle('is-active', Math.abs(Number(btn.dataset.speed) - r) < 0.01);
  }

  const abStatus = $('#ab-status-text');
  if (engine.loopA !== null && engine.loopB !== null) {
    abStatus.textContent = `${formatTime(engine.loopA)} → ${formatTime(engine.loopB)}`;
  } else if (engine.loopA !== null) {
    abStatus.textContent = `Điểm A: ${formatTime(engine.loopA)} (chọn B)`;
  } else {
    abStatus.textContent = 'Đang tắt';
  }
  updateNowPlayingBadges();
}

// Volume UI: iOS ignores audio.volume, so the slider only works there when the Web Audio DSP is on
function syncVolumeUI() {
  const controllable = engine.volumeControllable;
  $('.np-volume-row').hidden = !controllable;
  $('#np-volume-hint').hidden = controllable;
}

// Queue Sheet UI
function renderQueueSheet() {
  const nowBox = $('#queue-now-box');
  const listEl = $('#queue-list');
  const cur = getCurrentTrack();

  if (cur) {
    nowBox.innerHTML = `
      <h2 class="section-heading">Đang phát</h2>
      <div class="queue-item">
        <div class="mini-cover">${renderCoverHTML(cur)}</div>
        <div class="mini-info">
          <span class="mini-title">${escapeHtml(cur.title)}</span>
          <span class="mini-artist">${escapeHtml(cur.artist)}</span>
        </div>
      </div>
    `;
  } else {
    nowBox.innerHTML = '';
  }

  const upcoming = state.queue
    .map((id, idx) => ({ id, idx, track: state.trackMap.get(id) }))
    .filter((item) => item.idx > state.queueIndex && item.track);

  $('#queue-count').textContent = `${upcoming.length} bài`;

  if (!upcoming.length) {
    listEl.innerHTML = `<li class="sheet-note">Không có bài nào tiếp theo trong hàng chờ.</li>`;
    return;
  }

  listEl.innerHTML = upcoming.map(({ track, idx }, pos) => `
    <li class="queue-item">
      <button type="button" class="track-main-btn" data-queue-jump="${idx}">
        <div class="mini-cover">${renderCoverHTML(track)}</div>
        <div class="mini-info">
          <span class="mini-title">${escapeHtml(track.title)}</span>
          <span class="mini-artist">${escapeHtml(track.artist)} • ${formatTime(track.duration)}</span>
        </div>
      </button>
      <div class="queue-controls">
        ${pos > 0 ? `<button type="button" class="icon-btn icon-btn--xs" data-queue-up="${idx}" aria-label="Đưa lên trên">↑</button>` : ''}
        ${pos < upcoming.length - 1 ? `<button type="button" class="icon-btn icon-btn--xs" data-queue-down="${idx}" aria-label="Đưa xuống dưới">↓</button>` : ''}
        <button type="button" class="icon-btn icon-btn--xs" data-queue-remove="${idx}" aria-label="Gỡ khỏi hàng chờ">✕</button>
      </div>
    </li>
  `).join('');
}

// Track Menu Sheet
function openTrackMenu(trackId) {
  const track = state.trackMap.get(trackId);
  if (!track) return;
  state.menuTargetTrackId = trackId;
  $('#track-menu-cover').innerHTML = renderCoverHTML(track);
  $('#track-menu-title').textContent = track.title;
  $('#track-menu-sub').textContent = `${track.artist} • ${formatBytes(track.fileSize)}`;
  $('#btn-menu-fav').textContent = track.isFavorite ? 'Bỏ khỏi Yêu thích' : 'Đánh dấu Yêu thích';
  $('#track-menu-dialog').showModal();
}

// Playlist Picker Sheet
function openPlaylistPicker(trackId = null) {
  state.playlistPickerTrackId = trackId;
  $('#playlist-dialog-title').textContent = trackId ? 'Thêm vào Playlist' : 'Tạo Playlist mới';
  $('#new-playlist-name').value = '';
  renderPlaylistPickerList();
  $('#playlist-dialog').showModal();
}

function renderPlaylistPickerList() {
  const listEl = $('#playlist-picker-list');
  const tid = state.playlistPickerTrackId;
  if (!tid) {
    listEl.innerHTML = state.playlists.length
      ? state.playlists.map((pl) => `
          <li class="group-row">
            <span class="track-title" style="flex:1">${escapeHtml(pl.name)}</span>
            <span class="meta-count">${(pl.trackIds || []).length} bài</span>
          </li>
        `).join('')
      : '<li class="sheet-note">Nhập tên ở trên để tạo playlist đầu tiên.</li>';
    return;
  }

  if (!state.playlists.length) {
    listEl.innerHTML = '<li class="sheet-note">Chưa có playlist nào — tạo nhanh một playlist ở ô phía trên.</li>';
    return;
  }

  listEl.innerHTML = state.playlists.map((pl) => {
    const has = (pl.trackIds || []).includes(tid);
    return `
      <li class="group-row">
        <button type="button" class="group-row-btn" data-toggle-pl-track="${pl.id}">
          <div class="track-text">
            <span class="track-title">${escapeHtml(pl.name)}</span>
            <span class="track-sub">${(pl.trackIds || []).length} bài hát</span>
          </div>
          <span class="accent-pill">${has ? '✓ Đã có' : '+ Thêm'}</span>
        </button>
      </li>
    `;
  }).join('');
}

// Edit Track Metadata Sheet
function openEditTrackDialog(trackId) {
  const track = state.trackMap.get(trackId);
  if (!track) return;
  state.editTargetTrackId = trackId;
  state.editCoverDraft = undefined;

  $('#edit-cover-preview').innerHTML = renderCoverHTML(track);
  $('#edit-title').value = track.title || '';
  $('#edit-artist').value = track.artist || '';
  $('#edit-album').value = track.album || '';
  $('#edit-year').value = track.year || '';
  $('#edit-track-dialog').showModal();
}

// Favorite Toggle
async function toggleFavorite(trackId) {
  const track = state.trackMap.get(trackId);
  if (!track) return;

  const updated = await updateTrackMeta(trackId, { isFavorite: !track.isFavorite });
  if (!updated) return;
  state.trackMap.set(trackId, updated);
  const idx = state.tracks.findIndex((t) => t.id === trackId);
  if (idx >= 0) state.tracks[idx] = updated;

  const cur = getCurrentTrack();
  if (cur && cur.id === trackId) {
    const favBtn = $('#btn-np-fav');
    favBtn.setAttribute('aria-pressed', updated.isFavorite ? 'true' : 'false');
    favBtn.setAttribute('aria-label', updated.isFavorite ? 'Bỏ yêu thích bài hát' : 'Yêu thích bài hát');
    const miniFavBtn = $('#btn-mini-fav');
    if (miniFavBtn) {
      miniFavBtn.setAttribute('aria-pressed', updated.isFavorite ? 'true' : 'false');
      miniFavBtn.setAttribute('aria-label', updated.isFavorite ? 'Bỏ yêu thích bài hát' : 'Yêu thích bài hát');
    }
  }

  state.dirtyViews.playlists = true;
  const needsListRebuild =
    (state.activeTab === 'library' && state.filterFavOnly) ||
    (state.detailContext?.type === 'smart' && state.detailContext.key === 'favorites');

  if (needsListRebuild) {
    renderAllViews();
  } else {
    // O(1) in-place update without tearing down the entire track list DOM
    const sel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? `[data-fav-id="${CSS.escape(trackId)}"]`
      : `[data-fav-id="${trackId}"]`;
    for (const btn of document.querySelectorAll(sel)) {
      btn.classList.toggle('is-fav', updated.isFavorite);
      btn.setAttribute('aria-pressed', updated.isFavorite ? 'true' : 'false');
      btn.setAttribute('aria-label', `${updated.isFavorite ? 'Bỏ yêu thích' : 'Yêu thích'} ${updated.title}`);
    }
    if (state.activeTab === 'playlists') renderSmartPlaylistCounts();
  }
  showToast(updated.isFavorite ? 'Đã thêm vào Yêu thích' : 'Đã bỏ khỏi Yêu thích');
}

// ============================================================================
// Save Path Manager & Download from Link (FE — saves directly to Files/Folder, NOT IndexedDB)
// ============================================================================

function sanitizeFileName(name, fallback = 'audio.mp3') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

function buildTargetFilename({ title, artist, originalName, ext }) {
  const cleanExt = (ext || 'mp3').replace(/^\./, '').toLowerCase();
  let base = '';
  if (state.saveFilenamePattern === 'original' && originalName) {
    base = originalName.replace(/\.[^/.]+$/, '');
  } else if (state.saveFilenamePattern === 'title' && title) {
    base = title;
  } else if (artist && title) {
    base = `${artist} - ${title}`;
  } else {
    base = title || (originalName ? originalName.replace(/\.[^/.]+$/, '') : `AuraMusic-${Date.now()}`);
  }
  return sanitizeFileName(`${base}.${cleanExt}`, `AuraMusic.${cleanExt}`);
}

function parseFilenameFromHeader(disposition) {
  if (!disposition) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(disposition);
  if (utf8Match) {
    try { return decodeURIComponent(utf8Match[1].replace(/['"]/g, '').trim()); } catch {}
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(disposition);
  return plainMatch ? plainMatch[1].trim() : null;
}

function getSaveDestinationLabel() {
  const folderHint = (state.saveFolderLabel || 'AuraMusic').trim();
  if (state.saveMode === 'custom-folder') {
    if (state.saveFolderHandle?.name) {
      return `Thư mục: ${state.saveFolderHandle.name}`;
    }
    return `Tệp (iPhone) • Thư mục gợi ý: ${folderHint}`;
  }
  if (state.saveMode === 'browser-downloads') {
    return 'Thư mục Tải về (Downloads) mặc định';
  }
  return `Tệp (iPhone / Share Sheet) • ${folderHint}`;
}

function syncSavePathUI({ syncApiInputs = false } = {}) {
  for (const btn of $$('[data-save-mode]')) {
    btn.classList.toggle('is-active', btn.dataset.saveMode === state.saveMode);
  }

  const supportsDirPicker = typeof window.showDirectoryPicker === 'function';
  const summaryEl = $('#save-path-summary');
  if (state.saveMode === 'files-share') {
    summaryEl.textContent = 'Mở bảng Chia sẻ của iPhone để chọn đúng thư mục trong ứng dụng Tệp (không lưu vào DB).';
  } else if (state.saveMode === 'browser-downloads') {
    summaryEl.textContent = 'Tải thẳng xuống thư mục Tải về (Downloads) của trình duyệt / Safari.';
  } else {
    summaryEl.textContent = supportsDirPicker
      ? 'Ghi tệp trực tiếp vào thư mục bạn chọn trên thiết bị qua File System API.'
      : 'Trên iPhone/Safari, iOS không cho web tự ghi thư mục hệ thống — app sẽ mở bảng "Lưu vào Tệp" kèm tên thư mục gợi ý bên dưới.';
  }

  const hasHandle = Boolean(state.saveFolderHandle?.name);
  const chosenEl = $('#chosen-folder-text');
  if (hasHandle) {
    chosenEl.textContent = `Đã chọn: ${state.saveFolderHandle.name} (ghi trực tiếp)`;
  } else if (!supportsDirPicker) {
    chosenEl.textContent = `iOS/Safari dùng bảng Lưu vào Tệp (gợi ý: ${state.saveFolderLabel || 'AuraMusic'})`;
  } else {
    chosenEl.textContent = 'Chưa chọn thư mục — nhấn "Chọn đường dẫn" để chọn thư mục lưu';
  }

  $('#btn-pick-folder').textContent = hasHandle ? 'Đổi thư mục' : 'Chọn đường dẫn';
  const clearFolderBtn = $('#btn-clear-folder');
  if (clearFolderBtn) clearFolderBtn.hidden = !hasHandle;

  const folderLabelInput = $('#save-folder-label');
  if (document.activeElement !== folderLabelInput) {
    folderLabelInput.value = state.saveFolderLabel || '';
  }
  $('#save-filename-pattern').value = state.saveFilenamePattern || 'artist-title';
  if (syncApiInputs) {
    $('#dl-api-url').value = state.dlApiUrl || '';
    $('#dl-api-token').value = state.dlApiToken || '';
  }

  const destEl = $('#dl-dest-text');
  if (destEl) destEl.textContent = getSaveDestinationLabel();
  const banner = $('#dl-api-banner');
  if (banner) banner.hidden = Boolean(state.dlApiUrl && state.dlApiUrl.trim());
}

function setApiStatusUI(status, message) {
  const el = $('#dl-api-status');
  if (!el) return;
  if (!status || !message) {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('data-status');
    return;
  }
  el.hidden = false;
  el.dataset.status = status;
  el.textContent = message;
}

async function testBackendConnection({ url, token, showToastResult = true } = {}) {
  const rawUrl = String(url ?? $('#dl-api-url').value).trim();
  const rawToken = String(token ?? $('#dl-api-token').value).trim();

  if (!rawUrl) {
    setApiStatusUI('warn', 'Chưa nhập URL Backend / Cloudflare Worker');
    if (showToastResult) showToast('Hãy nhập URL Backend / Cloudflare Worker trước');
    return { ok: false, status: 'warn' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
  } catch {
    const msg = 'Kết nối thất bại: URL không hợp lệ (cần bắt đầu bằng https://)';
    setApiStatusUI('error', `✕ ${msg}`);
    if (showToastResult) showToast(msg);
    return { ok: false, status: 'error' };
  }

  if (state.isTestingApi) return { ok: false, status: 'checking' };
  state.isTestingApi = true;
  const testBtn = $('#btn-test-dl-config');
  if (testBtn) testBtn.disabled = true;
  setApiStatusUI('checking', 'Đang kiểm tra kết nối tới máy chủ...');

  const fetchWithTimeout = async (targetUrl, opts = {}, ms = 8000) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      return await fetch(targetUrl, { ...opts, cache: 'no-store', signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let resp = await fetchWithTimeout(parsed.toString(), { method: 'GET' });
    const ctype = (resp.headers.get('content-type') || '').toLowerCase();

    // Case 1: Official Aura Music Cloudflare Worker JSON health response
    if (resp.ok && ctype.includes('application/json')) {
      const data = await resp.json().catch(() => null);
      if (data && data.ok === true) {
        const modeLabel = data.mode ? ` (${data.mode})` : '';
        if (data.configured === false) {
          const msg = `Đã kết nối máy chủ${modeLabel}, nhưng chưa cấu hình UPSTREAM_API_URL trên Cloudflare`;
          setApiStatusUI('warn', `⚠ ${msg}`);
          if (showToastResult) showToast(msg, 4200);
          return { ok: false, status: 'warn' };
        }
        if (data.pinProtected) {
          if (!rawToken) {
            const msg = `Đã kết nối máy chủ${modeLabel}, nhưng cần nhập Mã bảo vệ / PIN`;
            setApiStatusUI('warn', `⚠ ${msg}`);
            if (showToastResult) showToast(msg, 3800);
            return { ok: false, status: 'warn' };
          }
          // Verify PIN via empty POST (Worker checks API_PIN first -> 401 wrong PIN, 400 valid PIN, 0 upstream quota used)
          const pinResp = await fetchWithTimeout(parsed.toString(), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rawToken}`
            },
            body: '{}'
          });
          if (pinResp.status === 401 || pinResp.status === 403) {
            const msg = 'Kết nối thất bại: Sai mã bảo vệ (API Key / PIN)';
            setApiStatusUI('error', `✕ ${msg}`);
            if (showToastResult) showToast(msg, 3800);
            return { ok: false, status: 'error' };
          }
          if (pinResp.status === 400 || pinResp.status === 422 || pinResp.ok) {
            const msg = `Kết nối thành công${modeLabel} • Mã PIN hợp lệ`;
            setApiStatusUI('ok', `✓ ${msg}`);
            if (showToastResult) showToast(msg);
            return { ok: true, status: 'ok' };
          }
          const msg = `Máy chủ báo lỗi khi xác thực (HTTP ${pinResp.status})`;
          setApiStatusUI('error', `✕ ${msg}`);
          if (showToastResult) showToast(msg, 3800);
          return { ok: false, status: 'error' };
        }

        const msg = `Kết nối thành công${modeLabel} • Sẵn sàng tải nhạc`;
        setApiStatusUI('ok', `✓ ${msg}`);
        if (showToastResult) showToast(msg);
        return { ok: true, status: 'ok' };
      }
    }

    // Case 2: Custom POST-only API that rejects GET with 405 -> verify reachability with OPTIONS/HEAD
    if (resp.status === 405) {
      resp = await fetchWithTimeout(parsed.toString(), { method: 'OPTIONS' })
        .catch(() => fetchWithTimeout(parsed.toString(), { method: 'HEAD' }));
    }

    if (resp.ok || resp.status === 204) {
      const msg = 'Kết nối thành công tới máy chủ Backend';
      setApiStatusUI('ok', `✓ ${msg}`);
      if (showToastResult) showToast(msg);
      return { ok: true, status: 'ok' };
    }
    if (resp.status === 401 || resp.status === 403) {
      const msg = 'Kết nối thất bại: Sai mã bảo vệ (API Key / PIN) hoặc bị từ chối quyền';
      setApiStatusUI('error', `✕ ${msg}`);
      if (showToastResult) showToast(msg, 3800);
      return { ok: false, status: 'error' };
    }
    if (resp.status === 404) {
      const msg = 'Kết nối thất bại: Không tìm thấy đường dẫn API (404)';
      setApiStatusUI('error', `✕ ${msg}`);
      if (showToastResult) showToast(msg, 3800);
      return { ok: false, status: 'error' };
    }
    const msg = `Kết nối thất bại: Máy chủ trả lỗi HTTP ${resp.status}`;
    setApiStatusUI('error', `✕ ${msg}`);
    if (showToastResult) showToast(msg, 3800);
    return { ok: false, status: 'error' };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    const msg = isTimeout
      ? 'Kết nối thất bại: Hết thời gian chờ (máy chủ không phản hồi)'
      : 'Kết nối thất bại: Không thể truy cập URL (kiểm tra mạng, HTTPS hoặc CORS)';
    setApiStatusUI('error', `✕ ${msg}`);
    if (showToastResult) showToast(msg, 4200);
    return { ok: false, status: 'error' };
  } finally {
    state.isTestingApi = false;
    if (testBtn) testBtn.disabled = false;
  }
}

const DL_FORMAT_META = {
  mp3:  { format: 'mp3',  quality: '320',  ext: 'mp3',  label: 'MP3',        hint: 'MP3 320kbps — Phổ biến nhất, tương thích mọi thiết bị' },
  m4a:  { format: 'm4a',  quality: '256',  ext: 'm4a',  label: 'M4A',        hint: 'M4A (AAC) — Tối ưu nhất cho iPhone, giải mã phần cứng nhẹ pin' },
  webm: { format: 'webm', quality: 'best', ext: 'webm', label: 'WEBM',       hint: 'WEBM (Opus gốc) — Giữ nguyên luồng nguồn, kén Safari iOS' },
  aac:  { format: 'aac',  quality: '256',  ext: 'aac',  label: 'AAC',        hint: 'AAC — Âm thanh sắc nét, dung lượng gọn' },
  flac: { format: 'flac', quality: 'best', ext: 'flac', label: 'FLAC',       hint: 'FLAC — Không nén thêm từ nguồn, dung lượng lớn (~25–35 MB/bài)' },
  opus: { format: 'opus', quality: 'best', ext: 'opus', label: 'OPUS',       hint: 'OPUS — Hiệu quả nén cao, giữ nguyên dải 20kHz' },
  ogg:  { format: 'ogg',  quality: 'best', ext: 'ogg',  label: 'OGG',        hint: 'OGG Vorbis — Định dạng mở cho máy tính & Android' },
  wav:  { format: 'wav',  quality: 'best', ext: 'wav',  label: 'WAV',        hint: 'WAV PCM — Không nén, dung lượng rất lớn (~45 MB/bài)' },
  360:  { format: '360',  quality: '360',  ext: 'mp4',  label: 'MP4 (360p)', hint: 'Video MP4 360p — Nhẹ, tải nhanh' },
  480:  { format: '480',  quality: '480',  ext: 'mp4',  label: 'MP4 (480p)', hint: 'Video MP4 480p — Tiêu chuẩn' },
  720:  { format: '720',  quality: '720',  ext: 'mp4',  label: 'MP4 (720p)', hint: 'Video MP4 HD 720p' },
  1080: { format: '1080', quality: '1080', ext: 'mp4',  label: 'MP4 (1080p)', hint: 'Video MP4 Full HD 1080p' }
};

function syncDlFormatUI() {
  const sel = $('#dl-format-select');
  if (!DL_FORMAT_META[state.dlFormat]) state.dlFormat = 'mp3';
  if (sel) sel.value = state.dlFormat;
  const hint = $('#dl-format-hint');
  if (hint) hint.textContent = DL_FORMAT_META[state.dlFormat].hint;
}

function renderDownloadView() {
  syncSavePathUI();
  syncDlFormatUI();
  renderDownloadHistory();
}

function renderDownloadHistory() {
  state.dirtyViews.download = false;
  const listEl = $('#dl-history-list');
  const clearBtn = $('#btn-clear-dl-history');
  if (!state.dlHistory.length) {
    clearBtn.hidden = true;
    listEl.innerHTML = `<li class="empty-state"><p>Chưa có tệp nào được tải xuống. Dán link YouTube ở trên để tải nhạc và lưu về ứng dụng Tệp.</p></li>`;
    return;
  }

  clearBtn.hidden = false;
  listEl.innerHTML = state.dlHistory.map((item) => `
    <li class="group-row">
      <div class="track-text">
        <span class="track-title">${escapeHtml(item.filename || item.title)}</span>
        <span class="track-sub">${escapeHtml(item.formatLabel || item.format)} • ${formatBytes(item.size)} • ${escapeHtml(item.dest || 'Tệp')}</span>
      </div>
      ${item.url ? `<button type="button" class="chip-btn chip-btn--subtle" data-dl-refill="${escapeHtml(item.url)}">Dùng lại</button>` : ''}
    </li>
  `).join('');
}

function pushDownloadHistory(entry) {
  state.dlHistory = [entry, ...state.dlHistory].slice(0, 30);
  setSetting('dlHistory', state.dlHistory).catch(() => {});
  renderDownloadHistory();
}

async function saveBlobToDevice(blob, filename, { allowShare = true } = {}) {
  const safeName = sanitizeFileName(filename, 'AuraMusic.mp3');

  // 1. Direct write into picked OS folder (Desktop Chrome/Edge File System Access API)
  if (state.saveMode === 'custom-folder' && state.saveFolderHandle) {
    try {
      let perm = await state.saveFolderHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        perm = await state.saveFolderHandle.requestPermission({ mode: 'readwrite' });
      }
      if (perm === 'granted') {
        const fileHandle = await state.saveFolderHandle.getFileHandle(safeName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
        showToast(`Đã lưu "${safeName}" vào thư mục "${state.saveFolderHandle.name}"`);
        return { saved: true, method: 'folder', dest: state.saveFolderHandle.name };
      }
    } catch (err) {
      if (err?.name === 'AbortError') return { saved: false, method: 'cancelled' };
      console.warn('Direct folder write failed, falling back:', err);
    }
  }

  // 2. Native iOS Share Sheet ("Save to Files" / "Lưu vào Tệp") — works reliably inside iOS Standalone PWA!
  if (allowShare && (state.saveMode === 'files-share' || (state.saveMode === 'custom-folder' && !state.saveFolderHandle))) {
    try {
      const file = new File([blob], safeName, { type: blob.type || guessMimeType(safeName) });
      if (typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({
          files: [file],
          title: safeName
        });
        showToast(`Đã mở bảng Lưu vào Tệp cho "${safeName}"`);
        return { saved: true, method: 'share', dest: state.saveFolderLabel || 'Tệp (iPhone)' };
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        showToast('Đã hủy lưu tệp');
        return { saved: false, method: 'cancelled' };
      }
      if (err?.name === 'NotAllowedError') {
        // Async fetch exceeded iOS gesture window — let the user tap the ready "Lưu vào Tệp" button
        showToast('Tệp đã sẵn sàng — nhấn "Lưu vào Tệp" để chọn thư mục trên iPhone');
        return { saved: false, method: 'needs-gesture' };
      }
    }
  }

  // 3. Standard browser download to Downloads folder
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showToast(`Đang tải "${safeName}" về thư mục Tải về`);
  return { saved: true, method: 'download', dest: 'Thư mục Tải về' };
}

async function exportTrackToFile(trackId) {
  const track = state.trackMap.get(trackId);
  if (!track) return;
  const blob = await getTrackAudioBlob(trackId);
  if (!blob) {
    showToast('Không tìm thấy dữ liệu âm thanh để lưu');
    return;
  }
  const ext = (track.fileName?.split('.').pop() || (track.mimeType?.includes('mp4') ? 'm4a' : track.mimeType?.includes('wav') ? 'wav' : 'mp3')).toLowerCase();
  const filename = buildTargetFilename({
    title: track.title,
    artist: track.artist,
    originalName: track.fileName,
    ext
  });
  await saveBlobToDevice(blob, filename);
}

function setDlStatus({ visible = true, text = '', pct = 0, ready = false, error = false }) {
  const box = $('#dl-status-box');
  box.hidden = !visible;
  if (!visible) return;
  $('#dl-status-text').textContent = text;
  $('#dl-status-pct').textContent = `${Math.round(pct)}%`;
  $('#dl-progress-bar').value = Math.max(0, Math.min(100, pct));
  $('#dl-ready-actions').hidden = !ready;
  const errActions = $('#dl-error-actions');
  if (errActions) errActions.hidden = !error;
}

async function readResponseBlobWithProgress(response, onProgress) {
  const total = Number(response.headers.get('content-length')) || 0;
  const contentType = response.headers.get('content-type') || 'audio/mpeg';
  if (!response.body || typeof response.body.getReader !== 'function') {
    const blob = await response.blob();
    onProgress(100);
    return blob;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (total > 0) {
      onProgress(Math.min(99, Math.round((loaded / total) * 100)));
    } else {
      onProgress(Math.min(95, 25 + Math.round(loaded / 100000)));
    }
  }
  onProgress(100);
  return new Blob(chunks, { type: contentType });
}

async function startLinkDownload(rawUrl) {
  if (state.dlBusy) return;
  const urlStr = (rawUrl || '').trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid protocol');
  } catch {
    showToast('Vui lòng nhập đường dẫn hợp lệ (https://...)');
    return;
  }

  const chosen = DL_FORMAT_META[state.dlFormat] || DL_FORMAT_META.mp3;
  const isDirectAudio = /\.(mp3|m4a|aac|wav|flac|ogg|opus)(\?.*)?$/i.test(parsedUrl.pathname);

  if (!state.dlApiUrl && !isDirectAudio) {
    showToast('Cần cấu hình URL Backend / Cloudflare Worker trong Cài đặt trước');
    $('#dl-api-banner').hidden = false;
    return;
  }

  state.dlBusy = true;
  state.pendingDownloadedFile = null;
  $('#btn-start-download').disabled = true;
  setDlStatus({ visible: true, text: 'Đang gửi yêu cầu trích xuất âm thanh...', pct: 8, ready: false });

  try {
    let blob;
    let filename = '';
    let title = '';
    let artist = '';

    if (isDirectAudio && !state.dlApiUrl) {
      const resp = await fetch(urlStr);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const headerName = parseFilenameFromHeader(resp.headers.get('content-disposition'));
      const pathName = decodeURIComponent(parsedUrl.pathname.split('/').pop() || '');
      blob = await readResponseBlobWithProgress(resp, (p) => {
        setDlStatus({ visible: true, text: 'Đang tải tệp âm thanh...', pct: p, ready: false });
      });
      filename = sanitizeFileName(headerName || pathName || `audio.${chosen.ext}`);
      title = filename.replace(/\.[^/.]+$/, '');
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (state.dlApiToken) headers.Authorization = `Bearer ${state.dlApiToken}`;

      const resp = await fetch(state.dlApiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          url: urlStr,
          format: chosen.format,
          quality: chosen.quality,
          filenamePattern: state.saveFilenamePattern
        })
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(errText ? `Lỗi API (${resp.status}): ${errText.slice(0, 120)}` : `Lỗi API HTTP ${resp.status}`);
      }

      const ctype = (resp.headers.get('content-type') || '').toLowerCase();
      if (ctype.includes('application/json')) {
        let data = await resp.json();
        title = data.title || '';
        artist = data.artist || '';

        // Support async job polling backends ({ id, progressUrl })
        if (!data.downloadUrl && data.progressUrl) {
          let attempts = 0;
          while (attempts < 90) {
            attempts++;
            await new Promise((r) => setTimeout(r, 1500));
            const pHeaders = state.dlApiToken ? { Authorization: `Bearer ${state.dlApiToken}` } : {};
            const pResp = await fetch(data.progressUrl, { headers: pHeaders, cache: 'no-store' });
            if (!pResp.ok) throw new Error(`Lỗi kiểm tra tiến độ (${pResp.status})`);
            const pData = await pResp.json();
            const rawProg = Number(pData.progress || 0);
            const pct = rawProg > 100 ? Math.min(90, Math.round(rawProg / 11.5)) : Math.min(90, rawProg);
            setDlStatus({ visible: true, text: pData.text || 'Đang chuyển mã âm thanh...', pct: Math.max(15, pct), ready: false });
            if (pData.error) throw new Error(pData.error);
            if (pData.downloadUrl || pData.download_url) {
              data = { ...data, ...pData, downloadUrl: pData.downloadUrl || pData.download_url };
              break;
            }
          }
        }

        const dlUrl = data.downloadUrl || data.download_url || data.url;
        if (!dlUrl) throw new Error(data.error || 'Backend không trả về liên kết tải tệp');

        setDlStatus({ visible: true, text: 'Đang tải tệp về thiết bị...', pct: 60, ready: false });
        const fileResp = await fetch(dlUrl);
        if (!fileResp.ok) throw new Error(`Không thể tải tệp (${fileResp.status})`);
        const headerName = parseFilenameFromHeader(fileResp.headers.get('content-disposition'));
        blob = await readResponseBlobWithProgress(fileResp, (p) => {
          setDlStatus({ visible: true, text: 'Đang tải tệp về thiết bị...', pct: Math.max(60, p), ready: false });
        });
        filename = buildTargetFilename({
          title: data.title || title,
          artist: data.artist || artist,
          originalName: data.filename || headerName,
          ext: chosen.ext
        });
      } else {
        // Direct audio stream returned by Worker/Backend
        const headerName = parseFilenameFromHeader(resp.headers.get('content-disposition'));
        title = decodeURIComponent(resp.headers.get('x-track-title') || '');
        artist = decodeURIComponent(resp.headers.get('x-track-artist') || '');
        blob = await readResponseBlobWithProgress(resp, (p) => {
          setDlStatus({ visible: true, text: 'Đang nhận tệp âm thanh...', pct: p, ready: false });
        });
        filename = buildTargetFilename({
          title,
          artist,
          originalName: headerName,
          ext: chosen.ext
        });
      }
    }

    state.pendingDownloadedFile = {
      blob,
      filename,
      title: title || filename.replace(/\.[^/.]+$/, ''),
      artist: artist || 'Tải từ Liên kết',
      mimeType: blob.type || guessMimeType(filename)
    };

    const result = await saveBlobToDevice(blob, filename);
    setDlStatus({
      visible: true,
      text: result.saved
        ? `Hoàn tất: ${filename}`
        : `Sẵn sàng lưu: ${filename}`,
      pct: 100,
      ready: true
    });

    pushDownloadHistory({
      id: makeId('dl'),
      url: urlStr,
      title: state.pendingDownloadedFile.title,
      filename,
      format: state.dlFormat,
      formatLabel: chosen.label,
      size: blob.size,
      dest: result.dest || getSaveDestinationLabel(),
      date: Date.now()
    });
  } catch (err) {
    console.error('Download failed:', err);
    setDlStatus({ visible: true, text: `Lỗi: ${err.message || 'Không thể tải tệp'}`, pct: 0, ready: false, error: true });
    showToast(err.message || 'Không thể tải tệp từ liên kết này');
  } finally {
    state.dlBusy = false;
    $('#btn-start-download').disabled = false;
  }
}

// Bind All Event Listeners
function bindEvents() {
  // File inputs
  const triggerAudioPicker = () => {
    $('#file-input').value = '';
    $('#file-input').click();
  };
  const triggerAnyPicker = () => {
    $('#file-input-any').value = '';
    $('#file-input-any').click();
  };

  $('#btn-add-files-header').addEventListener('click', triggerAudioPicker);
  $('#btn-empty-import').addEventListener('click', triggerAudioPicker);
  $('#btn-settings-import').addEventListener('click', triggerAudioPicker);
  $('#btn-settings-import-any').addEventListener('click', triggerAnyPicker);

  $('#file-input').addEventListener('change', (e) => importFiles(e.target.files));
  $('#file-input-any').addEventListener('change', (e) => importFiles(e.target.files));

  // Drag & Drop on Desktop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragDepth++;
      $('#drop-overlay').hidden = false;
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('#drop-overlay').hidden = true;
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('#drop-overlay').hidden = true;
    if (e.dataTransfer?.files?.length) {
      importFiles(e.dataTransfer.files);
    }
  });

  // iOS Install Guide
  const openInstallGuide = () => $('#ios-guide-dialog').showModal();
  $('#btn-install-header').addEventListener('click', openInstallGuide);
  $('#btn-show-ios-guide').addEventListener('click', openInstallGuide);
  $('#btn-settings-install').addEventListener('click', openInstallGuide);
  $('#btn-dismiss-banner').addEventListener('click', () => {
    $('#ios-install-banner').hidden = true;
    localStorage.setItem('aura_banner_dismissed', '1');
  });
  $('#btn-trigger-install').addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    $('#install-prompt-box').hidden = true;
  });

  // Tab bar navigation
  for (const btn of $$('.tab-item')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.nav));
  }
  $('#btn-back-detail').addEventListener('click', () => switchTab(state.activeTab));

  // Library controls
  const searchInput = $('#library-search');
  const clearSearchBtn = $('#btn-clear-search');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    clearSearchBtn.hidden = !state.searchQuery;
    // Debounce so large libraries don't re-render on every keystroke
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(renderLibraryView, 140);
  });
  // Hide fixed tab bar / mini player while the iOS keyboard is up
  searchInput.addEventListener('focus', () => document.body.classList.add('kb-open'));
  searchInput.addEventListener('blur', () => document.body.classList.remove('kb-open'));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchInput.blur();
  });
  clearSearchBtn.addEventListener('click', () => {
    state.searchQuery = '';
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    searchInput.focus();
    renderLibraryView();
  });

  $('#btn-filter-fav').addEventListener('click', (e) => {
    state.filterFavOnly = !state.filterFavOnly;
    e.currentTarget.setAttribute('aria-pressed', state.filterFavOnly ? 'true' : 'false');
    renderLibraryView();
  });

  $('#library-sort').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderLibraryView();
  });

  $('#btn-play-all').addEventListener('click', () => {
    const ids = getFilteredSortedLibrary().map((t) => t.id);
    startQueue(ids, 0, 'Thư viện', { autoPlay: true, forceShuffle: false });
  });

  $('#btn-shuffle-all').addEventListener('click', () => {
    const ids = getFilteredSortedLibrary().map((t) => t.id);
    startQueue(ids, 0, 'Thư viện', { autoPlay: true, forceShuffle: true });
  });

  // Browse segmented tabs
  for (const btn of $$('[data-browse-tab]')) {
    btn.addEventListener('click', () => {
      state.browseSubTab = btn.dataset.browseTab;
      for (const b of $$('[data-browse-tab]')) {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      renderBrowseView();
    });
  }

  // Smart Playlists
  for (const card of $$('[data-smart-playlist]')) {
    card.addEventListener('click', () => {
      const key = card.dataset.smartPlaylist;
      const titles = { favorites: 'Bài hát Yêu thích', recent: 'Nghe gần đây', 'most-played': 'Nghe nhiều nhất' };
      openDetailView({ type: 'smart', key, title: titles[key] });
    });
  }

  $('#btn-new-playlist').addEventListener('click', () => openPlaylistPicker(null));

  // Detail View Play / Shuffle / Manage
  $('#btn-detail-play').addEventListener('click', () => {
    const ids = getDetailTracks().map((t) => t.id);
    startQueue(ids, 0, state.detailContext?.title || 'Danh sách', { autoPlay: true, forceShuffle: false });
  });
  $('#btn-detail-shuffle').addEventListener('click', () => {
    const ids = getDetailTracks().map((t) => t.id);
    startQueue(ids, 0, state.detailContext?.title || 'Danh sách', { autoPlay: true, forceShuffle: true });
  });
  $('#btn-detail-manage').addEventListener('click', async () => {
    if (state.detailContext?.type !== 'playlist') return;
    const pl = state.playlists.find((p) => p.id === state.detailContext.key);
    if (!pl) return;
    const ok = await askConfirm({
      title: `Xóa playlist "${pl.name}"?`,
      message: 'Các tệp nhạc trong thư viện vẫn được giữ nguyên, chỉ xóa danh sách phát này.',
      okLabel: 'Xóa playlist'
    });
    if (ok) {
      await deletePlaylist(pl.id);
      await loadLibraryData();
      switchTab('playlists');
      showToast('Đã xóa playlist');
    }
  });

  // Delegated clicks inside main content (track play, fav, menu, album, artist, playlist)
  $('#main-content').addEventListener('click', async (e) => {
    const playBtn = e.target.closest('[data-play-index]');
    if (playBtn) {
      const idx = Number(playBtn.dataset.playIndex);
      const ctx = playBtn.dataset.playContext;
      const list = ctx === 'detail' ? getDetailTracks() : getFilteredSortedLibrary();
      const label = ctx === 'detail' ? (state.detailContext?.title || 'Danh sách') : 'Thư viện';
      const clickedTrack = list[idx];
      const cur = getCurrentTrack();
      if (cur && clickedTrack && cur.id === clickedTrack.id) {
        const willPlay = !engine.isPlaying;
        if (willPlay) {
          ensureSavedDspActive();
          warmSwAdjacentNow();
        }
        await engine.togglePlay();
        if (willPlay && engine.isPlaying) preloadAdjacentTracks().catch(() => {});
      } else {
        await startQueue(list.map((t) => t.id), idx, label, { autoPlay: true });
      }
      return;
    }

    const favBtn = e.target.closest('[data-fav-id]');
    if (favBtn) {
      await toggleFavorite(favBtn.dataset.favId);
      return;
    }

    const menuBtn = e.target.closest('[data-menu-id]');
    if (menuBtn) {
      openTrackMenu(menuBtn.dataset.menuId);
      return;
    }

    const albumCard = e.target.closest('[data-open-album]');
    if (albumCard) {
      const name = albumCard.dataset.openAlbum;
      openDetailView({ type: 'album', key: name, title: name });
      return;
    }

    const artistBtn = e.target.closest('[data-open-artist]');
    if (artistBtn) {
      const name = artistBtn.dataset.openArtist;
      openDetailView({ type: 'artist', key: name, title: name });
      return;
    }

    const plBtn = e.target.closest('[data-open-playlist]');
    if (plBtn) {
      const pl = state.playlists.find((p) => p.id === plBtn.dataset.openPlaylist);
      if (pl) openDetailView({ type: 'playlist', key: pl.id, title: pl.name });
      return;
    }

    const delPlBtn = e.target.closest('[data-delete-playlist]');
    if (delPlBtn) {
      const pl = state.playlists.find((p) => p.id === delPlBtn.dataset.deletePlaylist);
      if (!pl) return;
      const ok = await askConfirm({
        title: `Xóa playlist "${pl.name}"?`,
        message: 'Các bài hát gốc trong máy không bị ảnh hưởng.',
        okLabel: 'Xóa'
      });
      if (ok) {
        await deletePlaylist(pl.id);
        await loadLibraryData();
        showToast('Đã xóa playlist');
      }
    }
  });

  // Mini Player & Now Playing Sheet
  const npDialog = $('#now-playing-dialog');
  let miniSwipeBlockClickUntil = 0;

  // Horizontal swipe-to-change-track helper (supports iOS touch + desktop drag)
  const attachTrackSwipe = (surfaceEl, { moveEl, ignoreSelector = null, prevHint = null, nextHint = null, tilt = false, isDisabled = null, onSwipeEnd = null }) => {
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let lastDx = 0;
    let lockedAxis = null; // 'x' | 'y' | null

    const clearHints = () => {
      if (prevHint) prevHint.style.opacity = '0';
      if (nextHint) nextHint.style.opacity = '0';
    };

    const resetTransform = (animate = true) => {
      moveEl.classList.remove('is-swiping');
      moveEl.style.transition = animate ? 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease' : 'none';
      moveEl.style.transform = '';
      moveEl.style.opacity = '';
      clearHints();
      if (animate) {
        setTimeout(() => {
          if (!lockedAxis) moveEl.style.transition = '';
        }, 260);
      }
    };

    const animateTrackSwitch = (dir, actionFn) => {
      // dir: -1 (swiped left -> next), +1 (swiped right -> prev)
      moveEl.classList.remove('is-swiping');
      moveEl.style.transition = 'transform 0.13s ease-in, opacity 0.13s ease-in';
      moveEl.style.transform = `translateX(${dir * 52}px)`;
      moveEl.style.opacity = '0';
      clearHints();
      actionFn();
      setTimeout(() => {
        moveEl.style.transition = 'none';
        moveEl.style.transform = `translateX(${-dir * 38}px)`;
        moveEl.style.opacity = '0';
        requestAnimationFrame(() => {
          moveEl.style.transition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s ease-out';
          moveEl.style.transform = '';
          moveEl.style.opacity = '';
          setTimeout(() => { moveEl.style.transition = ''; }, 260);
        });
      }, 135);
    };

    surfaceEl.addEventListener('dragstart', (e) => e.preventDefault());

    surfaceEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (isDisabled && isDisabled()) return;
      if (ignoreSelector && e.target.closest(ignoreSelector)) return;
      if (state.queue.length < 1) return;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      startTime = Date.now();
      lastDx = 0;
      lockedAxis = null;
    });

    surfaceEl.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      if (isDisabled && isDisabled()) {
        pointerId = null;
        lockedAxis = null;
        lastDx = 0;
        resetTransform(false);
        return;
      }
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      if (!lockedAxis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.15) {
          lockedAxis = 'x';
          moveEl.classList.add('is-swiping');
          moveEl.style.transition = 'none';
          try { surfaceEl.setPointerCapture(e.pointerId); } catch {}
        } else {
          lockedAxis = 'y';
          return;
        }
      }

      if (lockedAxis !== 'x') return;
      lastDx = dx;
      const clamped = Math.max(-120, Math.min(120, dx));
      const visualDx = Math.abs(dx) <= 90 ? dx : Math.sign(dx) * (90 + (Math.abs(clamped) - 90) * 0.4);
      const progress = Math.min(1, Math.abs(dx) / 72);

      moveEl.style.transform = tilt
        ? `translateX(${visualDx}px) rotate(${visualDx * 0.035}deg)`
        : `translateX(${visualDx}px)`;
      moveEl.style.opacity = String(1 - progress * 0.35);

      if (prevHint) prevHint.style.opacity = dx > 12 ? String(progress) : '0';
      if (nextHint) nextHint.style.opacity = dx < -12 ? String(progress) : '0';
    });

    const finishGesture = (e, cancelled = false) => {
      if (pointerId === null || (e && e.pointerId !== pointerId)) return;
      const wasHorizontal = lockedAxis === 'x';
      const dx = lastDx;
      const dt = Math.max(1, Date.now() - startTime);
      const velocity = Math.abs(dx) / dt;

      pointerId = null;
      lockedAxis = null;
      lastDx = 0;

      if (!wasHorizontal) return;
      if (onSwipeEnd) onSwipeEnd();

      const triggered = !cancelled && (Math.abs(dx) >= 52 || (Math.abs(dx) >= 26 && velocity > 0.32));
      if (triggered) {
        if (dx < 0) {
          animateTrackSwitch(-1, () => nextTrack(false));
        } else {
          animateTrackSwitch(1, () => prevTrack({ force: true }));
        }
      } else {
        resetTransform(true);
      }
    };

    surfaceEl.addEventListener('pointerup', (e) => finishGesture(e, false));
    surfaceEl.addEventListener('pointercancel', (e) => finishGesture(e, true));
  };

  // Swipe left/right on Mini Player pill to skip Next / Previous track (strictly disabled while quick tray is open)
  const miniPill = $('#mini-player-pill');
  const miniEl = $('#mini-player');
  attachTrackSwipe(miniPill, {
    moveEl: $('#btn-expand-player'),
    ignoreSelector: '.mini-controls, .mini-fav-btn',
    prevHint: $('.mini-swipe-hint--prev'),
    nextHint: $('.mini-swipe-hint--next'),
    isDisabled: () => miniEl.classList.contains('is-expanded'),
    onSwipeEnd: () => { miniSwipeBlockClickUntil = Date.now() + 360; }
  });

  // Long-press (400ms) or desktop right-click on Mini Player pill to reveal Quick Actions Tray
  let lpTimer = null;
  let lpStartX = 0;
  let lpStartY = 0;
  let lpPointerId = null;

  const cancelMiniLongPress = () => {
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
    lpPointerId = null;
  };

  miniPill.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (miniEl.classList.contains('is-expanded')) return;
    if (!getCurrentTrack()) return;
    cancelMiniLongPress();
    lpPointerId = e.pointerId;
    lpStartX = e.clientX;
    lpStartY = e.clientY;
    lpTimer = setTimeout(() => {
      lpTimer = null;
      lpPointerId = null;
      miniSwipeBlockClickUntil = Date.now() + 500;
      openMiniQuickTray();
    }, 400);
  });

  miniPill.addEventListener('pointermove', (e) => {
    if (lpPointerId === null || e.pointerId !== lpPointerId) return;
    if (Math.abs(e.clientX - lpStartX) > 10 || Math.abs(e.clientY - lpStartY) > 10) {
      cancelMiniLongPress();
    }
  });

  miniPill.addEventListener('pointerup', cancelMiniLongPress);
  miniPill.addEventListener('pointercancel', cancelMiniLongPress);
  miniPill.addEventListener('contextmenu', (e) => {
    if (!getCurrentTrack()) return;
    e.preventDefault();
    cancelMiniLongPress();
    openMiniQuickTray();
  });

  $('#mini-quick-backdrop').addEventListener('click', () => closeMiniQuickTray());

  // Roving tabindex fallback for #mini-quick-tray toolbar when native focusgroup is unsupported (Modern Web Guidance)
  const miniQuickTray = $('#mini-quick-tray');
  const miniQuickItems = Array.from(miniQuickTray.querySelectorAll('.mini-quick-btn'));
  if (!('focusGroup' in HTMLElement.prototype) && miniQuickItems.length) {
    miniQuickItems.forEach((b, i) => { b.tabIndex = i ? -1 : 0; });
    miniQuickTray.addEventListener('focusin', ({ target }) => {
      if (miniQuickItems.includes(target)) {
        miniQuickItems.forEach((b) => { b.tabIndex = b === target ? 0 : -1; });
      }
    });
    miniQuickTray.addEventListener('keydown', (e) => {
      const idx = miniQuickItems.indexOf(document.activeElement);
      if (idx < 0) return;
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % miniQuickItems.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + miniQuickItems.length) % miniQuickItems.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = miniQuickItems.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        miniQuickItems[nextIdx].focus();
      }
    });
  }

  miniQuickTray.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mini-action]');
    if (!btn) return;
    const action = btn.dataset.miniAction;
    const cur = getCurrentTrack();
    if (!cur) {
      closeMiniQuickTray();
      return;
    }
    if (action === 'shuffle') {
      toggleShuffle();
    } else if (action === 'repeat') {
      cycleRepeat();
    } else if (action === 'queue') {
      closeMiniQuickTray();
      renderQueueSheet();
      $('#queue-dialog').showModal();
    } else if (action === 'playlist') {
      closeMiniQuickTray();
      openPlaylistPicker(cur.id);
    } else if (action === 'more') {
      closeMiniQuickTray();
      openTrackMenu(cur.id);
    }
  });

  // Swipe left/right on full-screen Album Art to skip Next / Previous track
  attachTrackSwipe($('#np-art-frame'), {
    moveEl: $('#np-art-frame'),
    tilt: true
  });

  $('#btn-expand-player').addEventListener('click', (e) => {
    if (Date.now() < miniSwipeBlockClickUntil) {
      e.preventDefault();
      return;
    }
    if (miniEl.classList.contains('is-expanded')) {
      closeMiniQuickTray();
      return;
    }
    if (!getCurrentTrack()) return;
    document.body.classList.add('np-open');
    npDialog.showModal();
    updateTimeUI(engine.currentTime, engine.duration, true);
  });
  $('#btn-expand-player').addEventListener('keydown', (e) => {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      openMiniQuickTray({ focusFirst: true });
    }
  });
  $('#btn-np-close').addEventListener('click', () => npDialog.close());
  npDialog.addEventListener('close', () => {
    document.body.classList.remove('np-open');
  });

  // Gentle touch swipe-down on Now Playing header/artwork to dismiss
  let touchStartY = 0;
  let touchStartX = 0;
  npDialog.addEventListener('touchstart', (e) => {
    if (e.target.closest('input[type="range"]')) return;
    touchStartY = e.touches[0].clientY;
    touchStartX = e.touches[0].clientX;
  }, { passive: true });
  npDialog.addEventListener('touchend', (e) => {
    if (!touchStartY) return;
    const dy = e.changedTouches[0].clientY - touchStartY;
    const dx = Math.abs(e.changedTouches[0].clientX - touchStartX);
    touchStartY = 0;
    if (dy > 95 && dy > dx * 1.6) {
      npDialog.close();
    }
  }, { passive: true });

  $('#btn-mini-prev').addEventListener('click', (e) => {
    if (Date.now() < miniSwipeBlockClickUntil) { e.preventDefault(); return; }
    prevTrack();
  });
  $('#btn-mini-play').addEventListener('click', (e) => {
    if (Date.now() < miniSwipeBlockClickUntil) { e.preventDefault(); return; }
    const willPlay = !engine.isPlaying;
    if (willPlay) {
      ensureSavedDspActive();
      warmSwAdjacentNow();
    }
    engine.togglePlay();
    if (willPlay) preloadAdjacentTracks().catch(() => {});
  });
  $('#btn-mini-next').addEventListener('click', (e) => {
    if (Date.now() < miniSwipeBlockClickUntil) { e.preventDefault(); return; }
    nextTrack(false);
  });
  $('#btn-mini-fav').addEventListener('click', (e) => {
    if (Date.now() < miniSwipeBlockClickUntil) { e.preventDefault(); return; }
    const cur = getCurrentTrack();
    if (cur) toggleFavorite(cur.id);
  });

  // Now Playing Controls
  $('#btn-np-more').addEventListener('click', () => {
    const cur = getCurrentTrack();
    if (cur) openTrackMenu(cur.id);
  });
  $('#btn-np-fav').addEventListener('click', () => {
    const cur = getCurrentTrack();
    if (cur) toggleFavorite(cur.id);
  });

  $('#btn-play-pause').addEventListener('click', () => {
    const willPlay = !engine.isPlaying;
    if (willPlay) {
      ensureSavedDspActive();
      warmSwAdjacentNow();
    }
    engine.togglePlay();
    if (willPlay) preloadAdjacentTracks().catch(() => {});
  });
  const seekByAndSave = (delta) => {
    engine.seekBy(delta);
    const cur = getCurrentTrack();
    if (cur) saveQuickPosition(cur.id, engine.currentTime);
  };
  $('#btn-next').addEventListener('click', () => nextTrack(false));
  $('#btn-prev').addEventListener('click', () => prevTrack());
  $('#btn-back-15').addEventListener('click', () => seekByAndSave(-15));
  $('#btn-fwd-15').addEventListener('click', () => seekByAndSave(15));
  $('#btn-shuffle').addEventListener('click', toggleShuffle);
  $('#btn-repeat').addEventListener('click', cycleRepeat);

  // Seek Slider
  const seekSlider = $('#np-seek');
  seekSlider.addEventListener('pointerdown', () => { state.isSeeking = true; });
  seekSlider.addEventListener('input', () => {
    state.isSeeking = true;
    const val = Number(seekSlider.value);
    $('#np-current-time').textContent = formatTime(val);
    seekSlider.setAttribute('aria-valuetext', `${formatTime(val)} / ${formatTime(engine.duration)}`);
    syncRangeSlider(seekSlider);
  });
  const commitSeek = () => {
    if (!state.isSeeking) return;
    state.isSeeking = false;
    const targetPos = Number(seekSlider.value);
    engine.seek(targetPos);
    const curTrack = getCurrentTrack();
    if (curTrack) saveQuickPosition(curTrack.id, targetPos);
  };
  seekSlider.addEventListener('change', commitSeek);
  seekSlider.addEventListener('pointerup', commitSeek);

  $('#btn-toggle-remaining').addEventListener('click', () => {
    state.showRemainingTime = !state.showRemainingTime;
    updateTimeUI(engine.currentTime, engine.duration, true);
  });

  // Volume Controls
  let prevNonZeroVolume = 1;
  const volSlider = $('#np-volume');
  const updateVolUI = (v) => {
    volSlider.value = v;
    const pct = Math.round(v * 100);
    volSlider.setAttribute('aria-valuetext', `${pct}%`);
    $('#np-volume-pct').textContent = `${pct}%`;
    syncRangeSlider(volSlider);
  };
  volSlider.addEventListener('input', () => {
    const v = Number(volSlider.value);
    if (v > 0) prevNonZeroVolume = v;
    engine.setVolume(v);
    updateVolUI(v);
    setSetting('volume', v).catch(() => {});
  });
  $('#btn-mute').addEventListener('click', () => {
    const v = engine.baseVolume > 0 ? 0 : (prevNonZeroVolume || 1);
    engine.setVolume(v);
    updateVolUI(v);
    setSetting('volume', v).catch(() => {});
  });

  // Dock Sheets
  $('#btn-dock-eq').addEventListener('click', () => {
    syncEqualizerUI();
    $('#eq-dialog').showModal();
  });
  $('#btn-open-eq-settings').addEventListener('click', () => {
    syncEqualizerUI();
    $('#eq-dialog').showModal();
  });

  const openSleepSheet = () => {
    syncSleepTimerUI();
    $('#sleep-dialog').showModal();
    syncSleepWheels(false);
    requestAnimationFrame(() => syncSleepWheels(false));
  };
  $('#btn-dock-sleep').addEventListener('click', openSleepSheet);
  $('#btn-open-sleep-settings').addEventListener('click', openSleepSheet);

  $('#btn-dock-speed').addEventListener('click', () => {
    syncSpeedAndABUI();
    $('#speed-dialog').showModal();
  });

  $('#btn-dock-queue').addEventListener('click', () => {
    renderQueueSheet();
    $('#queue-dialog').showModal();
  });

  // DSP Toggle & Equalizer Events
  const handleDspToggle = (checked) => {
    if (checked) {
      const ok = engine.enableDSP();
      if (ok) {
        state.dspEnabled = true;
        setSetting('dspEnabled', true).catch(() => {});
        showToast(isIOSDevice()
          ? 'Đã bật và lưu trạng thái EQ (tắt DSP nếu muốn phát nền khóa máy ổn định nhất)'
          : 'Đã bật và lưu trạng thái Equalizer 5 băng tần');
      } else {
        state.dspEnabled = false;
        setSetting('dspEnabled', false).catch(() => {});
        showToast('Trình duyệt không hỗ trợ Web Audio DSP');
      }
    } else {
      state.dspEnabled = false;
      setSetting('dspEnabled', false).catch(() => {});
      engine.disableDSP();
      showToast('Đã tắt hoàn toàn DSP — chế độ phát nền iPhone ổn định nhất');
    }
    syncEqualizerUI();
    syncVolumeUI();
  };
  $('#dsp-toggle-settings').addEventListener('change', (e) => handleDspToggle(e.target.checked));
  $('#dsp-toggle-eq').addEventListener('change', (e) => handleDspToggle(e.target.checked));

  $('#eq-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-eq-preset]');
    if (!btn) return;
    engine.applyEqPreset(btn.dataset.eqPreset, true);
    if (engine.dspActive) {
      state.dspEnabled = true;
      setSetting('dspEnabled', true).catch(() => {});
    }
    setSetting('eqPreset', engine.eqPreset).catch(() => {});
    setSetting('eqGains', engine.eqGains).catch(() => {});
    syncEqualizerUI();
    syncVolumeUI();
  });

  $('#eq-bands').addEventListener('input', (e) => {
    const slider = e.target.closest('[data-eq-index]');
    if (!slider) return;
    const idx = Number(slider.dataset.eqIndex);
    const val = Number(slider.value);
    engine.setEqBand(idx, val, true);
    if (engine.dspActive) {
      state.dspEnabled = true;
      setSetting('dspEnabled', true).catch(() => {});
    }
    setSetting('eqPreset', 'custom').catch(() => {});
    setSetting('eqGains', engine.eqGains).catch(() => {});
    syncEqualizerUI();
    syncVolumeUI();
  });

  $('#btn-eq-reset').addEventListener('click', () => {
    engine.applyEqPreset('flat', false);
    setSetting('eqPreset', 'flat').catch(() => {});
    setSetting('eqGains', engine.eqGains).catch(() => {});
    syncEqualizerUI();
    showToast('Đã đặt lại Equalizer về 0 dB');
  });

  // Sleep Timer Events + iOS-style Scroll-Snap Wheel Picker (Hours 0..23, Minutes 0..59)
  const formatSleepDurationText = (totalMinutes) => {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    if (h > 0 && m > 0) return `${h} giờ ${m} phút`;
    if (h > 0) return `${h} giờ`;
    return `${m} phút`;
  };

  const updateSleepSubmitLabel = () => {
    const total = state.sleepCustomHours * 60 + state.sleepCustomMinutes;
    const btn = $('#btn-sleep-custom-submit');
    if (!btn) return;
    btn.disabled = total <= 0;
    btn.textContent = total > 0
      ? `Đặt hẹn giờ: ${formatSleepDurationText(total)}`
      : 'Chọn thời gian lớn hơn 0 phút';
  };

  const WHEEL_ITEM_H = 36;
  const createWheelPicker = (container, { min, max, initialValue, onChange }) => {
    const items = [];
    const frag = document.createDocumentFragment();
    for (let v = min; v <= max; v++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wheel-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', 'false');
      btn.tabIndex = -1;
      btn.dataset.wheelVal = String(v);
      btn.textContent = String(v);
      frag.appendChild(btn);
      items.push(btn);
    }
    container.innerHTML = '';
    container.appendChild(frag);

    let currentIdx = Math.max(0, Math.min(items.length - 1, initialValue - min));
    let paintedIdx = -1;
    let ignoreScrollUntil = 0;

    const getItemHeight = () => items[0]?.offsetHeight || WHEEL_ITEM_H;

    const paintActive = (idx, settled = false) => {
      const clamped = Math.max(0, Math.min(items.length - 1, idx));
      if (paintedIdx !== clamped) {
        if (paintedIdx >= 0) {
          items[paintedIdx]?.classList.remove('is-active');
          items[paintedIdx]?.setAttribute('aria-selected', 'false');
          items[paintedIdx]?.removeAttribute('aria-current');
          items[paintedIdx - 1]?.classList.remove('is-near');
          items[paintedIdx + 1]?.classList.remove('is-near');
        }
        paintedIdx = clamped;
        items[clamped]?.classList.add('is-active');
        items[clamped]?.setAttribute('aria-selected', 'true');
        items[clamped - 1]?.classList.add('is-near');
        items[clamped + 1]?.classList.add('is-near');
      }
      if (settled && items[clamped]) {
        items[clamped].setAttribute('aria-current', 'true');
      }
      if (currentIdx !== clamped) {
        currentIdx = clamped;
        onChange(min + currentIdx);
      }
    };

    const indexFromScroll = () => {
      const h = getItemHeight();
      return Math.max(0, Math.min(items.length - 1, Math.round(container.scrollTop / h)));
    };

    const scrollToIndex = (idx, smooth = false) => {
      const clamped = Math.max(0, Math.min(items.length - 1, idx));
      paintActive(clamped, !smooth);
      if (container.offsetHeight === 0) return;
      const top = clamped * getItemHeight();
      if (smooth) {
        container.scrollTo({ top, behavior: 'smooth' });
      } else {
        ignoreScrollUntil = Date.now() + 80;
        container.scrollTop = top;
      }
    };

    // Click any visible number to smoothly snap it to center (native iOS UIPickerView behavior)
    container.addEventListener('click', (e) => {
      const item = e.target.closest('.wheel-item');
      if (!item) return;
      const val = Number(item.dataset.wheelVal);
      if (Number.isFinite(val)) scrollToIndex(val - min, true);
    });

    // Keyboard navigation on the listbox
    container.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        scrollToIndex(currentIdx + 1, true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        scrollToIndex(currentIdx - 1, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        scrollToIndex(0, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        scrollToIndex(items.length - 1, true);
      }
    });

    // Native Scroll Snap Events (Chrome/Edge 129+) + mandatory rAF/scrollend fallback (iOS Safari/Firefox)
    if ('onscrollsnapchanging' in HTMLElement.prototype && 'onscrollsnapchange' in HTMLElement.prototype) {
      container.addEventListener('scrollsnapchanging', (e) => {
        if (container.offsetHeight === 0 || Date.now() < ignoreScrollUntil) return;
        const target = e.snapTargetBlock;
        if (!target) return;
        const val = Number(target.dataset?.wheelVal);
        if (Number.isFinite(val)) paintActive(val - min, false);
      });
      container.addEventListener('scrollsnapchange', (e) => {
        if (container.offsetHeight === 0 || Date.now() < ignoreScrollUntil) return;
        const target = e.snapTargetBlock;
        const idx = target && Number.isFinite(Number(target.dataset?.wheelVal))
          ? Number(target.dataset.wheelVal) - min
          : indexFromScroll();
        paintActive(idx, true);
      });
    } else {
      let rafId = null;
      let settleTimer = null;
      const commitSettled = () => {
        clearTimeout(settleTimer);
        if (container.offsetHeight === 0 || Date.now() < ignoreScrollUntil) return;
        paintActive(indexFromScroll(), true);
      };
      container.addEventListener('scroll', () => {
        if (container.offsetHeight === 0 || Date.now() < ignoreScrollUntil) return;
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            if (container.offsetHeight === 0 || Date.now() < ignoreScrollUntil) return;
            paintActive(indexFromScroll(), false);
          });
        }
        clearTimeout(settleTimer);
        settleTimer = setTimeout(commitSettled, 90);
      }, { passive: true });
      container.addEventListener('scrollend', commitSettled, { passive: true });
    }

    paintActive(currentIdx, true);
    return {
      setValue: (val, smooth = false) => scrollToIndex(val - min, smooth),
      syncScroll: (smooth = false) => scrollToIndex(currentIdx, smooth)
    };
  };

  const hoursWheel = createWheelPicker($('#sleep-wheel-hours'), {
    min: 0,
    max: 23,
    initialValue: state.sleepCustomHours,
    onChange: (val) => {
      state.sleepCustomHours = val;
      updateSleepSubmitLabel();
    }
  });
  const minutesWheel = createWheelPicker($('#sleep-wheel-minutes'), {
    min: 0,
    max: 59,
    initialValue: state.sleepCustomMinutes,
    onChange: (val) => {
      state.sleepCustomMinutes = val;
      updateSleepSubmitLabel();
    }
  });

  function syncSleepWheels(smooth = false) {
    hoursWheel.setValue(state.sleepCustomHours, smooth);
    minutesWheel.setValue(state.sleepCustomMinutes, smooth);
    updateSleepSubmitLabel();
  }
  state._syncSleepWheels = syncSleepWheels;

  $('#sleep-dialog').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sleep-min]');
    if (!btn) return;
    const mins = Number(btn.dataset.sleepMin);
    engine.setSleepTimerMinutes(mins);
    syncSleepTimerUI();
    $('#sleep-dialog').close();
    showToast(`Đã hẹn giờ tắt nhạc sau ${formatSleepDurationText(mins)}`);
  });

  $('#sleep-custom-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const totalMinutes = Math.min(1439, state.sleepCustomHours * 60 + state.sleepCustomMinutes);
    if (totalMinutes <= 0) {
      showToast('Vui lòng chọn thời gian lớn hơn 0 phút');
      return;
    }
    setSetting('sleepCustomMinutes', totalMinutes).catch(() => {});
    engine.setSleepTimerMinutes(totalMinutes);
    syncSleepTimerUI();
    $('#sleep-dialog').close();
    showToast(`Đã hẹn giờ tắt nhạc sau ${formatSleepDurationText(totalMinutes)}`);
  });
  $('#btn-sleep-eot').addEventListener('click', () => {
    engine.setSleepTimerEndOfTrack();
    syncSleepTimerUI();
    $('#sleep-dialog').close();
    showToast('Nhạc sẽ dừng sau khi hết bài hiện tại');
  });
  $('#btn-sleep-cancel').addEventListener('click', () => {
    engine.clearSleepTimer();
    syncSleepTimerUI();
    showToast('Đã hủy hẹn giờ tắt nhạc');
  });

  // Speed & A-B Loop Events
  $('#speed-slider').addEventListener('input', (e) => {
    const r = Number(e.target.value);
    engine.setPlaybackRate(r);
    setSetting('playbackRate', r).catch(() => {});
    syncSpeedAndABUI();
  });
  $('#speed-dialog').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-speed]');
    if (!btn) return;
    const r = Number(btn.dataset.speed);
    engine.setPlaybackRate(r);
    setSetting('playbackRate', r).catch(() => {});
    syncSpeedAndABUI();
  });
  $('#btn-set-a').addEventListener('click', () => {
    engine.setLoopPointA();
    syncSpeedAndABUI();
    showToast(`Đã đặt điểm A tại ${formatTime(engine.loopA)}`);
  });
  $('#btn-set-b').addEventListener('click', () => {
    engine.setLoopPointB();
    syncSpeedAndABUI();
    if (engine.loopB !== null) {
      showToast(`Đang lặp đoạn ${formatTime(engine.loopA)} → ${formatTime(engine.loopB)}`);
    } else {
      showToast('Điểm B phải nằm sau điểm A');
    }
  });
  $('#btn-clear-ab').addEventListener('click', () => {
    engine.clearABLoop();
    syncSpeedAndABUI();
    showToast('Đã tắt lặp đoạn A–B');
  });

  // Queue Sheet Interactions
  $('#queue-list').addEventListener('click', async (e) => {
    const jump = e.target.closest('[data-queue-jump]');
    if (jump) {
      await playAtQueueIndex(Number(jump.dataset.queueJump), { autoPlay: true });
      return;
    }
    const up = e.target.closest('[data-queue-up]');
    if (up) {
      const i = Number(up.dataset.queueUp);
      if (i > state.queueIndex + 1) {
        [state.queue[i - 1], state.queue[i]] = [state.queue[i], state.queue[i - 1]];
        renderQueueSheet();
      }
      return;
    }
    const down = e.target.closest('[data-queue-down]');
    if (down) {
      const i = Number(down.dataset.queueDown);
      if (i < state.queue.length - 1) {
        [state.queue[i + 1], state.queue[i]] = [state.queue[i], state.queue[i + 1]];
        renderQueueSheet();
      }
      return;
    }
    const rem = e.target.closest('[data-queue-remove]');
    if (rem) {
      const i = Number(rem.dataset.queueRemove);
      state.queue.splice(i, 1);
      renderQueueSheet();
    }
  });

  // Track Menu Sheet Actions
  $('#track-menu-dialog').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-track-action]');
    if (!btn || !state.menuTargetTrackId) return;
    const tid = state.menuTargetTrackId;
    const action = btn.dataset.trackAction;
    $('#track-menu-dialog').close();

    if (action === 'play-next') {
      if (!state.queue.length) {
        await startQueue([tid], 0, 'Hàng chờ', { autoPlay: true });
      } else {
        state.queue.splice(state.queueIndex + 1, 0, tid);
        renderQueueSheet();
        showToast('Sẽ phát tiếp theo');
      }
    } else if (action === 'add-queue') {
      if (!state.queue.length) {
        await startQueue([tid], 0, 'Hàng chờ', { autoPlay: true });
      } else {
        state.queue.push(tid);
        renderQueueSheet();
        showToast('Đã thêm vào cuối hàng chờ');
      }
    } else if (action === 'add-playlist') {
      openPlaylistPicker(tid);
    } else if (action === 'toggle-fav') {
      await toggleFavorite(tid);
    } else if (action === 'save-file') {
      await exportTrackToFile(tid);
    } else if (action === 'edit-meta') {
      openEditTrackDialog(tid);
    } else if (action === 'delete') {
      const track = state.trackMap.get(tid);
      if (!track) return;
      const ok = await askConfirm({
        title: `Xóa "${track.title}"?`,
        message: 'Bài hát sẽ bị xóa khỏi bộ nhớ offline của ứng dụng trên thiết bị này.',
        okLabel: 'Xóa bài hát'
      });
      if (ok) {
        await removeTracksByIds([tid]);
        showToast('Đã xóa bài hát');
      }
    }
  });

  // Create Playlist & Toggle Track in Playlist
  $('#create-playlist-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#new-playlist-name');
    const name = input.value.trim();
    if (!name) return;
    const pl = {
      id: makeId('pl'),
      name,
      trackIds: state.playlistPickerTrackId ? [state.playlistPickerTrackId] : [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    await savePlaylist(pl);
    input.value = '';
    await loadLibraryData();
    renderPlaylistPickerList();
    showToast(`Đã tạo playlist "${name}"`);
  });

  $('#playlist-picker-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-toggle-pl-track]');
    if (!btn || !state.playlistPickerTrackId) return;
    const pl = state.playlists.find((p) => p.id === btn.dataset.togglePlTrack);
    if (!pl) return;
    const tid = state.playlistPickerTrackId;
    const exists = pl.trackIds.includes(tid);
    pl.trackIds = exists ? pl.trackIds.filter((id) => id !== tid) : [...pl.trackIds, tid];
    pl.updatedAt = Date.now();
    await savePlaylist(pl);
    await loadLibraryData();
    renderPlaylistPickerList();
    showToast(exists ? `Đã gỡ khỏi "${pl.name}"` : `Đã thêm vào "${pl.name}"`);
  });

  // Edit Track Metadata Form
  $('#btn-change-cover').addEventListener('click', () => {
    $('#cover-input').value = '';
    $('#cover-input').click();
  });
  $('#cover-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const processed = await processCoverImage(file);
    if (processed.coverDataUrl) {
      state.editCoverDraft = processed;
      $('#edit-cover-preview').innerHTML = `<img src="${processed.coverDataUrl}" alt="">`;
    }
  });
  $('#btn-remove-cover').addEventListener('click', () => {
    state.editCoverDraft = null;
    $('#edit-cover-preview').innerHTML = renderCoverHTML(null, $('#edit-title').value);
  });

  $('#edit-track-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.editTargetTrackId) return;
    const patch = {
      title: $('#edit-title').value.trim() || 'Bài hát chưa đặt tên',
      artist: $('#edit-artist').value.trim() || 'Nghệ sĩ chưa rõ',
      album: $('#edit-album').value.trim() || 'Thư viện cá nhân',
      year: $('#edit-year').value.trim()
    };
    if (state.editCoverDraft === null) {
      patch.hasCover = false;
      patch.coverThumb = null;
      patch.accentColor = getFallbackPalette(`${patch.title}-${patch.artist}`).accent;
      await setCover(state.editTargetTrackId, null);
      state.coverCache.delete(state.editTargetTrackId);
    } else if (state.editCoverDraft && state.editCoverDraft.coverDataUrl) {
      patch.hasCover = true;
      patch.coverThumb = state.editCoverDraft.coverThumb || null;
      if (state.editCoverDraft.accentColor) patch.accentColor = state.editCoverDraft.accentColor;
      await setCover(state.editTargetTrackId, state.editCoverDraft.coverDataUrl);
      state.coverCache.delete(state.editTargetTrackId);
    }

    const updated = await updateTrackMeta(state.editTargetTrackId, patch);
    $('#edit-track-dialog').close();
    if (updated) {
      await loadLibraryData();
      const cur = getCurrentTrack();
      if (cur && cur.id === updated.id) {
        document.documentElement.style.setProperty('--track-accent', updated.accentColor || '#ff3b8d');
        const fullUrl = await getFullCoverUrl(updated);
        updateNowPlayingMeta(updated, fullUrl);
        engine.setArtwork(updated, fullUrl);
      }
      showToast('Đã lưu thông tin bài hát');
    }
  });

  // Settings Theme & Clear Library
  for (const btn of $$('[data-theme-choice]')) {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.themeChoice;
      applyTheme(choice);
      setSetting('theme', choice).catch(() => {});
    });
  }

  // Save Path & Download Settings Events
  for (const btn of $$('[data-save-mode]')) {
    btn.addEventListener('click', () => {
      state.saveMode = btn.dataset.saveMode;
      setSetting('saveMode', state.saveMode).catch(() => {});
      syncSavePathUI();
      showToast(`Đã chọn lưu về: ${getSaveDestinationLabel()}`);
    });
  }

  const pickFolderBtn = $('#btn-pick-folder');
  pickFolderBtn.addEventListener('click', async () => {
    if (typeof window.showDirectoryPicker === 'function') {
      if (state.isPickingFolder) return;
      state.isPickingFolder = true;
      pickFolderBtn.disabled = true;
      try {
        // Call showDirectoryPicker synchronously inside click handler (preserves transient user activation)
        // Use a safe well-known startIn ('music') without sticky picker id so re-picking never hits stale/blocked handles.
        const handle = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'music' });
        if (!handle) return;
        state.saveFolderHandle = handle;
        state.saveMode = 'custom-folder';
        state.saveFolderLabel = handle.name;
        syncSavePathUI();
        showToast(`Đã chọn thư mục lưu: ${handle.name}`);
        // Persist mode & label in 1 tx; persist handle separately so structured-clone quirks never block settings
        setSettings([
          ['saveMode', 'custom-folder'],
          ['saveFolderLabel', handle.name]
        ]).catch(() => {});
        setSetting('saveFolderHandle', handle).catch(() => {});
      } catch (err) {
        const name = err?.name || '';
        const rawMsg = String(err?.message || '');
        if (name === 'AbortError') {
          // User closed dialog (or Windows maximized-dialog quirk) — no error toast needed
        } else if (name === 'SecurityError' || /system files|sensitive|blocked/i.test(rawMsg)) {
          showToast('Trình duyệt chặn thư mục hệ thống (Desktop/Downloads/ổ C) — hãy tạo hoặc chọn thư mục con', 4800);
        } else if (name === 'NotAllowedError' && /already active/i.test(rawMsg)) {
          showToast('Hộp thoại chọn thư mục đang bị kẹt ở trình duyệt — hãy tải lại trang (F5) rồi thử lại', 4500);
        } else if (name === 'NotAllowedError') {
          showToast('Trình duyệt chưa cấp quyền ghi thư mục này — hãy chọn thư mục khác', 4200);
        } else {
          console.warn('Directory picker error:', name, rawMsg);
          showToast(`Không thể chọn thư mục (${name || 'lỗi trình duyệt'})`, 4000);
        }
      } finally {
        // Brief settle delay lets Windows native modal fully release before allowing a second click
        setTimeout(() => {
          state.isPickingFolder = false;
          pickFolderBtn.disabled = false;
        }, 180);
      }
    } else {
      state.saveMode = 'files-share';
      setSetting('saveMode', 'files-share').catch(() => {});
      syncSavePathUI();
      $('#save-folder-label').focus();
      showToast('iPhone dùng bảng "Lưu vào Tệp" — hãy nhập tên thư mục gợi ý bên dưới');
    }
  });

  $('#btn-clear-folder').addEventListener('click', () => {
    state.saveFolderHandle = null;
    if (state.saveMode === 'custom-folder') {
      state.saveMode = isIOSDevice() ? 'files-share' : 'browser-downloads';
    }
    syncSavePathUI();
    setSettings([
      ['saveFolderHandle', null],
      ['saveMode', state.saveMode]
    ]).catch(() => {});
    showToast('Đã bỏ chọn thư mục lưu trực tiếp');
  });

  $('#save-folder-label').addEventListener('change', (e) => {
    state.saveFolderLabel = e.target.value.trim() || 'AuraMusic';
    setSetting('saveFolderLabel', state.saveFolderLabel).catch(() => {});
    syncSavePathUI();
  });

  $('#save-filename-pattern').addEventListener('change', (e) => {
    state.saveFilenamePattern = e.target.value;
    setSetting('saveFilenamePattern', state.saveFilenamePattern).catch(() => {});
    showToast('Đã cập nhật định dạng tên tệp');
  });

  const clearStaleApiStatus = () => setApiStatusUI(null, '');
  $('#dl-api-url').addEventListener('input', clearStaleApiStatus);
  $('#dl-api-token').addEventListener('input', clearStaleApiStatus);

  $('#btn-save-dl-config').addEventListener('click', async () => {
    state.dlApiUrl = $('#dl-api-url').value.trim();
    state.dlApiToken = $('#dl-api-token').value.trim();
    await setSettings([
      ['dlApiUrl', state.dlApiUrl],
      ['dlApiToken', state.dlApiToken]
    ]);
    syncSavePathUI({ syncApiInputs: true });
    if (!state.dlApiUrl) {
      setApiStatusUI(null, '');
      showToast('Đã xóa cấu hình URL tải nhạc');
      return;
    }
    showToast('Đã lưu cấu hình — đang kiểm tra kết nối...');
    await testBackendConnection({
      url: state.dlApiUrl,
      token: state.dlApiToken,
      showToastResult: true
    });
  });

  $('#btn-test-dl-config').addEventListener('click', () => {
    testBackendConnection({ showToastResult: true });
  });

  // Download Tab Events
  const dlUrlInput = $('#dl-url-input');
  const dlClearBtn = $('#btn-dl-clear');
  const syncDlClear = () => { dlClearBtn.hidden = !dlUrlInput.value; };
  dlUrlInput.addEventListener('input', syncDlClear);
  dlUrlInput.addEventListener('focus', () => document.body.classList.add('kb-open'));
  dlUrlInput.addEventListener('blur', () => document.body.classList.remove('kb-open'));

  dlClearBtn.addEventListener('click', () => {
    dlUrlInput.value = '';
    syncDlClear();
    dlUrlInput.focus();
  });

  $('#btn-dl-paste').addEventListener('click', async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const text = (await navigator.clipboard.readText()).trim();
        if (text) {
          dlUrlInput.value = text;
          syncDlClear();
          showToast('Đã dán liên kết từ bộ nhớ tạm');
          return;
        }
      }
      dlUrlInput.focus();
      showToast('Chạm giữ vào ô nhập để Dán trên iPhone');
    } catch {
      dlUrlInput.focus();
      showToast('Chạm giữ vào ô nhập để Dán trên iPhone');
    }
  });

  $('#dl-format-select').addEventListener('change', (e) => {
    state.dlFormat = e.target.value;
    setSetting('dlFormat', state.dlFormat).catch(() => {});
    syncDlFormatUI();
  });

  const gotoSaveSettings = () => {
    switchTab('settings');
    setTimeout(() => {
      $('#save-path-summary')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  };
  $('#btn-dl-goto-settings').addEventListener('click', gotoSaveSettings);
  $('#btn-dl-change-dest').addEventListener('click', gotoSaveSettings);

  $('#dl-form').addEventListener('submit', (e) => {
    e.preventDefault();
    startLinkDownload(dlUrlInput.value);
  });

  // External fallback downloader (auto-copies entered URL synchronously so iOS Safari opens target="_blank" cleanly)
  for (const link of $$('[data-dl-fallback-link]')) {
    link.addEventListener('click', () => {
      const entered = dlUrlInput.value.trim();
      if (entered && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(entered).catch(() => {});
        showToast('Đã chép link — dán vào en.loader.to để tải về Tệp');
      }
    });
  }

  $('#btn-dl-save-now').addEventListener('click', () => {
    if (!state.pendingDownloadedFile) return;
    saveBlobToDevice(state.pendingDownloadedFile.blob, state.pendingDownloadedFile.filename);
  });

  $('#btn-dl-play-temp').addEventListener('click', async () => {
    if (!state.pendingDownloadedFile) return;
    engine.unlock();
    const { blob, filename, title, artist, mimeType } = state.pendingDownloadedFile;
    const tempFile = new File([blob], filename, { type: mimeType });
    const res = await importFiles([tempFile]);
    const targetKey = makeFileDupKey(filename, tempFile.size);
    const latest = res?.newlyAdded?.[0]
      || state.tracks.find((t) => makeFileDupKey(t.fileName, t.fileSize) === targetKey);
    if (latest) {
      if ((title && latest.title !== title) || (artist && latest.artist !== artist)) {
        const patch = {};
        if (title) patch.title = title;
        if (artist) patch.artist = artist;
        const updated = await updateTrackMeta(latest.id, patch).catch(() => null);
        if (updated) {
          state.trackMap.set(updated.id, updated);
          const idx = state.tracks.findIndex((t) => t.id === updated.id);
          if (idx >= 0) state.tracks[idx] = updated;
        }
      }
      const ids = state.tracks.map((t) => t.id);
      await startQueue(ids, Math.max(0, ids.indexOf(latest.id)), 'Tải từ liên kết', { autoPlay: true });
    }
  });

  $('#btn-clear-dl-history').addEventListener('click', () => {
    state.dlHistory = [];
    setSetting('dlHistory', []).catch(() => {});
    renderDownloadHistory();
    showToast('Đã xóa lịch sử tải');
  });

  $('#dl-history-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dl-refill]');
    if (!btn) return;
    dlUrlInput.value = btn.dataset.dlRefill;
    syncDlClear();
    dlUrlInput.focus();
  });

  $('#btn-check-update').addEventListener('click', async () => {
    showToast('Đang kiểm tra bản cập nhật...');
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
    } catch {}
    window.location.reload();
  });

  const openDuplicatesSheet = () => {
    renderDuplicatesSheet();
    $('#duplicates-dialog').showModal();
  };
  $('#btn-open-duplicates').addEventListener('click', openDuplicatesSheet);
  $('#btn-settings-duplicates').addEventListener('click', openDuplicatesSheet);

  $('#dup-groups-list').addEventListener('click', async (e) => {
    const playBtn = e.target.closest('[data-dup-play]');
    if (playBtn) {
      const tid = playBtn.dataset.dupPlay;
      const ids = state.tracks.map((t) => t.id);
      const idx = ids.indexOf(tid);
      if (idx >= 0) {
        await startQueue(ids, idx, 'Kiểm tra trùng lặp', { autoPlay: true });
      }
      return;
    }
    const delBtn = e.target.closest('[data-dup-delete]');
    if (delBtn) {
      const tid = delBtn.dataset.dupDelete;
      const track = state.trackMap.get(tid);
      if (!track) return;
      const ok = await askConfirm({
        title: `Xóa "${track.fileName || track.title}"?`,
        message: 'Chỉ xóa bản sao này khỏi thư viện, các bản còn lại vẫn được giữ nguyên.',
        okLabel: 'Xóa bản này'
      });
      if (ok) {
        await removeTracksByIds([tid]);
        showToast('Đã xóa bản trùng');
      }
    }
  });

  $('#btn-clean-all-dups').addEventListener('click', async () => {
    const { extraCount, extraBytes } = getDuplicateStats();
    if (!extraCount) return;
    const ok = await askConfirm({
      title: `Xóa ${extraCount} bản nhạc trùng?`,
      message: `Giữ lại 1 bản gốc cho mỗi nhóm và xóa ${extraCount} bản trùng dư (${formatBytes(extraBytes)}).`,
      okLabel: `Xóa ${extraCount} bản trùng`
    });
    if (!ok) return;
    const toRemove = [];
    for (const g of state.duplicateGroups) {
      for (let i = 1; i < g.tracks.length; i++) {
        toRemove.push(g.tracks[i].id);
      }
    }
    const removed = await removeTracksByIds(toRemove);
    showToast(`Đã dọn ${removed} bản nhạc trùng`);
  });

  $('#btn-clear-library').addEventListener('click', async () => {
    if (!state.tracks.length) {
      showToast('Thư viện hiện đang trống');
      return;
    }
    const ok = await askConfirm({
      title: 'Xóa toàn bộ thư viện nhạc?',
      message: `Hành động này sẽ xóa vĩnh viễn ${state.tracks.length} bài hát đã lưu trong bộ nhớ trình duyệt trên thiết bị.`,
      okLabel: 'Xóa toàn bộ'
    });
    if (ok) {
      engine.pause();
      await clearAllTracks();
      try { localStorage.removeItem(QUICK_POS_KEY); } catch {}
      state.coverCache.clear();
      evictSwAudioCache(null);
      clearPreloadedTracks();
      state.queue = [];
      state.originalQueue = [];
      state.queueIndex = -1;
      updateNowPlayingMeta(null);
      await loadLibraryData();
      showToast('Đã xóa toàn bộ thư viện');
    }
  });

  // Audio Engine Events
  let swIdleEvictTimer = null;

  async function recoverCurrentPlayback({ reason = 'error', resumeAt = 0, shouldPlay = true } = {}) {
    const cur = getCurrentTrack();
    if (!cur) return false;
    const isSwSrc = Boolean(engine.currentSourceUrl && engine.currentSourceUrl.includes('/offline-audio/'));
    const safeResume = Math.max(0, Number(resumeAt) || engine.lastGoodTime || 0);

    // Prevent recovery loops on a genuinely unsupported/corrupted file
    const startToken = engine._loadToken;
    const key = `${cur.id}:${startToken}`;
    if (state.lastRecoveryKey === key) return false;
    state.lastRecoveryKey = key;

    if (isSwSrc) {
      const cachedCover = state.coverCache.get(cur.id) || engine.artworkUrl || null;
      const pre = state.preloadedTracks.get(cur.id);
      if (pre?.objectUrl) {
        state.preloadedTracks.delete(cur.id);
        await engine.loadTrackUrl(cur, pre.objectUrl, {
          autoPlay: shouldPlay,
          startAt: safeResume,
          artworkUrl: pre.coverUrl || cachedCover,
          isBlob: true
        });
        setTimeout(probeSwAudioSupport, 3000);
        return true;
      }
      const blob = await getTrackAudioBlob(cur.id).catch(() => null);
      if (blob && getCurrentTrack()?.id === cur.id && engine._loadToken === startToken) {
        await engine.loadTrack(cur, blob, {
          autoPlay: shouldPlay,
          startAt: safeResume,
          artworkUrl: cachedCover
        });
        // Re-probe SW in background rather than permanently disabling SW streaming
        setTimeout(probeSwAudioSupport, 3000);
        return true;
      }
    } else if (reason === 'stall' && shouldPlay) {
      try {
        if (safeResume > 0) engine.audio.currentTime = safeResume;
        await engine.play();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  engine.addEventListener('play', () => {
    if (swIdleEvictTimer) {
      clearTimeout(swIdleEvictTimer);
      swIdleEvictTimer = null;
    }
    ensureSavedDspActive();
    startSwKeepalive();
    updatePlayStateUI();
  });
  engine.addEventListener('play-blocked', () => {
    stopSwKeepalive();
    updatePlayStateUI();
    showToast('Chạm nút Phát để bắt đầu nghe');
  });
  engine.addEventListener('pause', () => {
    stopSwKeepalive();
    updatePlayStateUI();
    const curTrack = getCurrentTrack();
    const pos = Math.max(0, engine.currentTime || 0);
    if (curTrack) {
      saveQuickPosition(curTrack.id, pos);
      setSetting('lastPosition', pos).catch(() => {});
    }
    // Only evict SW cache if paused while foregrounded for 5 minutes (keeps paused track warm for Lock Screen Play!)
    if (swIdleEvictTimer) clearTimeout(swIdleEvictTimer);
    swIdleEvictTimer = setTimeout(() => {
      swIdleEvictTimer = null;
      if (!engine.isPlaying && !document.hidden) evictSwAudioCache(null);
    }, 300000);
  });
  engine.addEventListener('timeupdate', (e) => updateTimeUI(e.detail.currentTime, e.detail.duration));
  engine.addEventListener('loadedmetadata', (e) => {
    const dur = e.detail.duration;
    updateTimeUI(engine.currentTime, dur);
    // Auto-backfill real duration for tracks whose probe timed out during a large batch import
    const cur = getCurrentTrack();
    if (cur && (!cur.duration || cur.duration <= 0) && Number.isFinite(dur) && dur > 0) {
      cur.duration = dur;
      state.dirtyViews.library = true;
      updateTrackMeta(cur.id, { duration: dur }).catch(() => {});
    }
  });
  engine.addEventListener('ended', () => nextTrack(true));
  engine.addEventListener('action-next', () => nextTrack(false));
  engine.addEventListener('action-prev', () => prevTrack());
  engine.addEventListener('sleeptimer-update', () => syncSleepTimerUI());
  engine.addEventListener('sleeptimer-triggered', () => {
    syncSleepTimerUI(true);
    showToast('Hẹn giờ tắt nhạc đã kích hoạt — Chúc bạn ngủ ngon!');
  });
  engine.addEventListener('stall-recover', async (e) => {
    await recoverCurrentPlayback({
      reason: 'stall',
      resumeAt: e.detail?.currentTime || 0,
      shouldPlay: true
    });
  });
  engine.addEventListener('error', async (e) => {
    const recovered = await recoverCurrentPlayback({
      reason: 'error',
      resumeAt: e.detail?.currentTime || 0,
      shouldPlay: Boolean(e.detail?.wasPlaying)
    });
    if (!recovered && !document.hidden) {
      showToast('Không thể phát định dạng tệp âm thanh này trên trình duyệt hiện tại');
    }
  });

  // Save position on exit
  window.addEventListener('pagehide', () => {
    stopSwKeepalive();
    const curTrack = getCurrentTrack();
    const pos = engine.currentTime || engine.lastGoodTime || 0;
    if (pos > 0) {
      if (curTrack) saveQuickPosition(curTrack.id, pos);
      setSetting('lastPosition', pos).catch(() => {});
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      const curTrack = getCurrentTrack();
      if (curTrack && engine.currentTime > 0) {
        saveQuickPosition(curTrack.id, engine.currentTime);
      }
      // Trim cached full-size covers to active + next track while backgrounded to save iOS RAM
      const curId = state.queue[state.queueIndex] || null;
      const nextId = state.queue.length >= 2
        ? state.queue[(state.queueIndex + 1) % state.queue.length]
        : null;
      for (const id of Array.from(state.coverCache.keys())) {
        if (id !== curId && id !== nextId) state.coverCache.delete(id);
      }
      return;
    }
    if (state.bgPendingUiSync) {
      state.bgPendingUiSync = false;
      syncForegroundTrackUI();
    }
    if (getCurrentTrack()) {
      updatePlayStateUI();
      updateTimeUI(engine.currentTime, engine.duration, true);
    }
    if (engine.isPlaying && !state.swAudioReady) {
      probeSwAudioSupport();
    }
    syncSleepTimerUI(true);
  });

  // Desktop Keyboard Shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#mini-player')?.classList.contains('is-expanded')) {
      e.preventDefault();
      closeMiniQuickTray({ restoreFocus: true });
      return;
    }
    if (e.target.closest('input, textarea, select')) return;
    if (!getCurrentTrack()) return;

    if (e.code === 'Space') {
      e.preventDefault();
      engine.togglePlay();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      if (e.shiftKey) nextTrack(false);
      else seekByAndSave(5);
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      if (e.shiftKey) prevTrack();
      else seekByAndSave(-5);
    } else if (e.code === 'KeyM') {
      $('#btn-mute').click();
    } else if (e.code === 'KeyS') {
      toggleShuffle();
    } else if (e.code === 'KeyR') {
      cycleRepeat();
    }
  });
}

// Bootstrap
async function init() {
  initDialogHelpers();
  initPWA();
  buildEqualizerUI();
  bindEvents();

  // Single IndexedDB transaction loads all settings + tracks + playlists at once
  const { settings, tracks: dbTracks, playlists } = await loadInitialSnapshot();
  const readPref = (key, fallback) => (settings.has(key) ? settings.get(key) : fallback);

  const savedTheme = readPref('theme', 'dark');
  const savedShuffle = readPref('shuffle', false);
  const savedRepeat = readPref('repeat', 'off');
  const savedRate = readPref('playbackRate', 1);
  const savedVol = readPref('volume', 1);
  const savedEqPreset = readPref('eqPreset', 'flat');
  const savedEqGains = readPref('eqGains', [0, 0, 0, 0, 0]);
  const savedDspEnabled = readPref('dspEnabled', false);
  const savedSleepCustomMin = readPref('sleepCustomMinutes', 20);
  const lastTrackId = readPref('lastTrackId', null);
  const lastPosition = readPref('lastPosition', 0);
  const lastQueueIds = readPref('lastQueueIds', []);
  const savedSaveMode = readPref('saveMode', isIOSDevice() ? 'files-share' : 'browser-downloads');
  const savedFolderHandle = readPref('saveFolderHandle', null);
  const savedFolderLabel = readPref('saveFolderLabel', 'AuraMusic');
  const savedFilenamePattern = readPref('saveFilenamePattern', 'artist-title');
  const savedDlApiUrl = readPref('dlApiUrl', '');
  const savedDlApiToken = readPref('dlApiToken', '');
  const savedDlFormat = readPref('dlFormat', 'mp3');
  const savedDlHistory = readPref('dlHistory', []);

  applyTheme(savedTheme);
  state.shuffle = Boolean(savedShuffle);
  state.repeat = ['off', 'all', 'one'].includes(savedRepeat) ? savedRepeat : 'off';
  engine.setNativeLoop(state.repeat === 'one');
  state.saveMode = savedSaveMode || (isIOSDevice() ? 'files-share' : 'browser-downloads');
  state.saveFolderHandle = savedFolderHandle || null;
  state.saveFolderLabel = savedFolderLabel || 'AuraMusic';
  state.saveFilenamePattern = savedFilenamePattern || 'artist-title';
  state.dlApiUrl = savedDlApiUrl || '';
  state.dlApiToken = savedDlApiToken || '';
  state.dlFormat = DL_FORMAT_META[savedDlFormat] ? savedDlFormat : 'mp3';
  state.dlHistory = Array.isArray(savedDlHistory) ? savedDlHistory : [];
  engine.setPlaybackRate(savedRate || 1);
  engine.setVolume(typeof savedVol === 'number' ? savedVol : 1);

  if (Array.isArray(savedEqGains) && savedEqGains.length === 5) {
    engine.eqGains = savedEqGains;
    engine.eqPreset = savedEqPreset || 'flat';
  }
  state.dspEnabled = Boolean(savedDspEnabled);

  const customMin = Number(savedSleepCustomMin) > 0 ? Math.min(1439, Math.round(Number(savedSleepCustomMin))) : 20;
  state.sleepCustomHours = Math.floor(customMin / 60);
  state.sleepCustomMinutes = customMin % 60;
  if (typeof state._syncSleepWheels === 'function') {
    state._syncSleepWheels(false);
  }

  // Sync sliders initial CSS variables
  $('#np-volume').value = engine.baseVolume;
  $('#np-volume-pct').textContent = `${Math.round(engine.baseVolume * 100)}%`;
  syncRangeSlider($('#np-volume'));
  syncRangeSlider($('#np-seek'));
  syncEqualizerUI();
  syncSpeedAndABUI();
  syncSleepTimerUI();
  updateTransportButtons();
  syncVolumeUI();
  syncSavePathUI({ syncApiInputs: true });
  syncDlFormatUI();

  applyLibraryData(dbTracks, playlists);

  // Restore last track into Mini Player (paused, ready to resume)
  if (lastTrackId && state.trackMap.has(lastTrackId)) {
    let q = Array.isArray(lastQueueIds) && lastQueueIds.length
      ? lastQueueIds.filter((id) => state.trackMap.has(id))
      : state.tracks.map((t) => t.id);
    if (q.length < 2 && state.tracks.length >= 2) {
      q = state.tracks.map((t) => t.id);
    }
    const idx = Math.max(0, q.indexOf(lastTrackId));
    state.originalQueue = [...q];
    state.queue = [...q];
    state.queueIndex = idx;
    const quickPos = readQuickPosition(lastTrackId);
    const restoredPos = quickPos !== null ? quickPos : (Number(lastPosition) || 0);
    await playAtQueueIndex(idx, { autoPlay: false, startAt: restoredPos });
  }

  // Request persistent storage so iOS Safari / Chrome won't auto-evict offline music under pressure
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }

  // Migrate covers from older databases in the background (non-blocking)
  setTimeout(() => backfillThumbnails().catch(() => {}), 600);
}

init().catch((err) => {
  console.error('Aura Music init failed:', err);
  showToast('Có lỗi khi khởi động bộ nhớ ứng dụng');
});
