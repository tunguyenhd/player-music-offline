# Aura Music PWA — Architecture Reference

Current baseline: **`v1.9.15`** (`aura-music-shell-v27`).

## 1. File Map (`D:\dev\aura-music-pwa`)

- **UI & Styles (Source)**:
  - `index.src.html` — 5-tab mobile shell (`Thư viện`, `Album`, `Playlist`, `Tải nhạc`, `Cài đặt`), left-controlled floating Mini Player (`Prev / Play-Pause / Next` on left, cover+meta center, `Favorite` right) with 400ms long-press expanded 5-action quick toolbar capsule (`Shuffle`, `Queue`, `Playlist`, `Repeat`, `More`), full-screen `#now-playing-dialog` (clean artwork stage), bottom-sheet `<dialog>` modals (`#eq-dialog`, `#sleep-dialog`, `#speed-dialog`, `#queue-dialog`, `#track-menu-dialog`, `#playlist-dialog`, `#edit-track-dialog`, `#duplicates-dialog`, `#ios-guide-dialog`, `#confirm-dialog`).
  - `css/styles.css` — Dark OLED + Light theme tokens, flex-column `.app-shell`, `content-visibility: auto` on `.track-item` / `.album-card` / `.group-row`, `contain: layout style` on fixed chrome & sheets, zero `backdrop-filter` / `filter: blur` / `@keyframes`.
- **Client JS Modules (Source → bundled into `dist/app.min.js`)**:
  - `js/db.js` — IndexedDB `AuraMusicDB` v2 (with `onclose`/`onversionchange` reset + automatic single-retry `openTx()` recovery if iOS WebKit closes the background DB connection):
    - `tracks`: lightweight metadata (`id`, `title`, `artist`, `album`, `year`, `duration`, `mimeType`, `fileName`, `fileSize`, `contentHash`, `dateAdded`, `playCount`, `lastPlayedAt`, `isFavorite`, `hasCover`, `coverThumb` 144px, `accentColor`).
    - `audioData`: `{ id, buffer, mimeType }` (raw ArrayBuffers separated from track list for fast startup).
    - `covers`: `{ id, dataUrl }` (512px full covers loaded lazily into 6-item LRU `state.coverCache`, trimmed on `document.hidden`).
    - `playlists`: `{ id, name, trackIds, updatedAt }`.
    - `meta`: key/value settings store (`theme`, `shuffle`, `repeat`, `playbackRate`, `volume`, `eqPreset`, `eqGains`, `dspEnabled`, `sleepCustomMinutes`, `lastTrackId`, `lastPosition`, `lastQueueIds`, `saveMode`, `saveFolderHandle`, `saveFolderLabel`, `saveFilenamePattern`, `dlApiUrl`, `dlApiToken`, `dlFormat`, `dlHistory`).
    - `loadInitialSnapshot()` reads `meta`, `tracks`, and `playlists` in **1 single readonly transaction** on startup.
  - `js/metadata.js` — Offline pure-JS ID3v2 (MP3), MP4/M4A atom, and FLAC tag/cover parser; WebP thumbnail + JPEG full-cover compressor; reused single `<audio>` duration probe.
  - `js/audio-engine.js` — `AudioEngine` wrapping `<audio>`, lazy 5-band `BiquadFilterNode` EQ (`disableDSP()` suppresses spurious `pause`, preserves `lastGoodTime`/`loop`, swaps `<audio>` + bounded `AudioContext` interruption resume), desktop-only auto-suspend of `AudioContext` 2.5s after `pause`, `_switching` guard during `loadTrackUrl()`, native `audio.loop` for `repeat === 'one'`, `playbackRate`-scaled background pre-end transition (`<=0.5s` immediate + precision timer for `0.5..1.65s` under 1 Hz iOS throttling + `_preEndToken` replay reset), 4s `stalled`/`waiting` recovery watchdog (preserving `lastGoodTime`), adaptive Sleep Timer (`1Hz` countdown, `250ms` in final 6s fade-out), A–B Loop, and iOS Lock Screen `MediaSession`.
  - `js/app.js` — App state, `dirtyViews` tab caching, cached `hotDom` refs for `4Hz` `timeupdate` (skips DOM writes when `document.hidden`), `localStorage` 5s playback position sync (zero background IndexedDB write contention; flushed to IDB on `pause`/`pagehide`/track switch), `O(1)` `renderTrackListsHighlight()` and `toggleFavorite()`, `Intl.Collator('vi', { numeric: true })`, `yieldToMain()`, lean RAM cache (SW-only 2-track RAM warm when SW active; 1-slot Blob fallback when SW inactive; 6-item `coverCache` trimmed when hidden), 20s `KEEPALIVE_AUDIO` SW ping while playing, seamless `stall-recover`/`error` Blob fallback preserving `currentTime`, swipe-to-skip on Mini Player & Album Art, Download tab with grouped Audio/Video `<select>` and `en.loader.to` fallback.
- **Service Worker & Build**:
  - `sw.src.js` → `sw.js`: Network-first with 2.5s timeout fallback for HTML/CSS/JS/manifest; Cache-first for icons/images; virtual `/offline-audio/<trackId>` zero-copy `Uint8Array` HTTP 206 byte-range streaming (`GET` & `HEAD`) with `Cache-Control: private, max-age=3600` & `ETag`, shared cached IndexedDB handle + 150ms retry on transient background open errors, `inFlightReads` deduplication for parallel `AVPlayer` Range probes, and strict 2-track / 28 MB RAM LRU budget protecting `activeTrackId` from prefetch eviction; `KEEPALIVE_AUDIO`, `PING_AUDIO_STREAM`, `WARM_AUDIO_CACHE`, and `EVICT_AUDIO_CACHE` message handlers.
  - `scripts/build.mjs`: `esbuild` bundler/minifier + safe block-aware HTML minifier (`npm.cmd run build`).
  - `server.mjs`: Local static HTTP server on port `4173` (`no-cache` for code assets).
- **Serverless Backend**:
  - `cloudflare-worker/src/worker.js` (+ `wrangler.toml`, `package.json`, `README.md`):
    - Supports `UPSTREAM_MODE`: `rapidapi` (currently live using `youtube-mp36.p.rapidapi.com/dl` with 6-attempt `processing` retry loop), `cobalt`, or `custom`.
    - Endpoints: `GET /health`, `POST /api/download` (Bearer `API_PIN` auth, CORS allowlist via comma-separated `ALLOWED_ORIGIN`), `GET /proxy` (HMAC-SHA256 signed 15-min TTL with SSRF checks).
    - Live Worker env vars configured in Cloudflare Dashboard: `ALLOWED_ORIGIN`, `API_PIN` (Secret), `UPSTREAM_MODE=rapidapi`, `UPSTREAM_API_URL`, `UPSTREAM_RAPIDAPI_HOST`, `UPSTREAM_API_KEY` (Secret).

## 2. Performance Baselines (`v1.9.15`)

- Bundled & minified payload: `dist/app.min.js` (~138.5 KB raw / ~41.6 KB gzip), `dist/styles.min.css` (~50.9 KB raw / ~10.0 KB gzip), `sw.js` (~6.5 KB raw / ~2.5 KB gzip), `index.html` (~49.8 KB raw / ~10.6 KB gzip) — **~64.7 KB gzip total**.
- Startup: 1 IndexedDB transaction + 2 code asset requests (`styles.min.css`, `app.min.js`).
- GPU audit command (must stay empty):
  ```powershell
  Select-String -Path D:\dev\aura-music-pwa\css\styles.css,D:\dev\aura-music-pwa\dist\styles.min.css -Pattern "backdrop-filter|filter:|@keyframes|animation:" -CaseSensitive:$false
  ```
