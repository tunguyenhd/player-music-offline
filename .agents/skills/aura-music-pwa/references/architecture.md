# Aura Music PWA — Architecture Reference

Current baseline: **`v1.9.11`** (`aura-music-shell-v23`).

## 1. File Map (`D:\dev\aura-music-pwa`)

- **UI & Styles (Source)**:
  - `index.src.html` — 5-tab mobile shell (`Thư viện`, `Album`, `Playlist`, `Tải nhạc`, `Cài đặt`), full-screen `#now-playing-dialog` (`Bìa đĩa` / `Lời bài hát`), bottom-sheet `<dialog>` modals (`#eq-dialog`, `#sleep-dialog` with presets + custom hours/minutes form, `#speed-dialog`, `#queue-dialog`, `#track-menu-dialog`, `#playlist-dialog`, `#edit-track-dialog`, `#ios-guide-dialog`, `#confirm-dialog`).
  - `css/styles.css` — Dark OLED + Light theme tokens, flex-column `.app-shell`, `content-visibility: auto` on `.track-item` / `.album-card` / `.group-row`, `contain: layout style` on fixed chrome & sheets, zero `backdrop-filter` / `filter: blur` / `@keyframes`.
- **Client JS Modules (Source → bundled into `dist/app.min.js`)**:
  - `js/db.js` — IndexedDB `AuraMusicDB` v2:
    - `tracks`: lightweight metadata (`id`, `title`, `artist`, `album`, `year`, `duration`, `mimeType`, `fileName`, `fileSize`, `dateAdded`, `playCount`, `lastPlayedAt`, `isFavorite`, `lyrics`, `hasCover`, `coverThumb` 144px, `accentColor`).
    - `audioData`: `{ id, buffer, mimeType }` (raw ArrayBuffers separated from track list for fast startup).
    - `covers`: `{ id, dataUrl }` (512px full covers loaded lazily into 10-item LRU `state.coverCache`).
    - `playlists`: `{ id, name, trackIds, updatedAt }`.
    - `meta`: key/value settings store (`theme`, `shuffle`, `repeat`, `playbackRate`, `volume`, `eqPreset`, `eqGains`, `dspEnabled`, `sleepCustomMinutes`, `lastTrackId`, `lastPosition`, `lastQueueIds`, `saveMode`, `saveFolderHandle`, `saveFolderLabel`, `saveFilenamePattern`, `sessionOnlyImport`, `dlApiUrl`, `dlApiToken`, `dlFormat`, `dlHistory`).
    - `loadInitialSnapshot()` reads `meta`, `tracks`, and `playlists` in **1 single readonly transaction** on startup.
  - `js/metadata.js` — Offline pure-JS ID3v2 (MP3), MP4/M4A atom, and FLAC tag/cover parser; LRC synced lyrics parser; WebP (with JPEG fallback) cover & 144px thumbnail compressor; `readTagsFromFileSlice()` reads only metadata headers/tails for large files in `sessionOnlyImport` mode without loading 50MB FLAC/WAV into RAM.
  - `js/audio-engine.js` — `AudioEngine` wrapping `<audio>`, lazy 5-band `BiquadFilterNode` EQ (`disableDSP()` swaps `<audio>`), desktop-only auto-suspend of `AudioContext` 2.5s after `pause` (disabled on iOS so Lock Screen resume never breaks), `_switching` guard during `loadTrackUrl()` (no redundant `audio.load()` when `autoPlay === true`), proactive `0.35s` pre-end transition when `document.hidden`, adaptive Sleep Timer (`1Hz` countdown, `250ms` in final 6s fade-out), A–B Loop, and iOS Lock Screen `MediaSession` (binds strictly on `'playing'` + one-shot 2-step `m_supportedCommands` flush once playback frames advance + 5s `setPositionState` sync, strictly `play`/`pause`/`previoustrack`/`nexttrack`/`seekto`).
  - `js/app.js` — App state, `dirtyViews` tab caching, cached `hotDom` refs for `4Hz` `timeupdate` (skips DOM writes when `document.hidden`), `O(1)` `renderTrackListsHighlight()` and `toggleFavorite()`, `O(log n)` binary-search synced lyrics, `Intl.Collator('vi', { numeric: true })`, `yieldToMain()` (`scheduler.yield()` fallback), 2-slot `preloadedTracks` (`prev` + `next`) + SW `WARM_AUDIO_CACHE`, deferred single-transaction `setSettings()` on track switch, swipe-to-skip on Mini Player & Album Art, Download tab with grouped Audio/Video `<select>` and `en.loader.to` fallback.
- **Service Worker & Build**:
  - `sw.src.js` → `sw.js`: Network-first with 2.5s timeout fallback for HTML/CSS/JS/manifest; Cache-first for icons/images; virtual `/offline-audio/<trackId>` zero-copy `Uint8Array` HTTP 206 byte-range streaming (supports `GET` & `HEAD`) backed by a 3-track RAM LRU cache (`WARM_AUDIO_CACHE` for `prev`, `cur`, `next`); `PING_AUDIO_STREAM` and `EVICT_AUDIO_CACHE` message handlers.
  - `scripts/build.mjs`: `esbuild` bundler/minifier + safe block-aware HTML minifier (`npm.cmd run build`).
  - `server.mjs`: Local static HTTP server on port `4173` (`no-cache` for code assets).
- **Serverless Backend**:
  - `cloudflare-worker/src/worker.js` (+ `wrangler.toml`, `package.json`, `README.md`):
    - Supports `UPSTREAM_MODE`: `rapidapi` (currently live using `youtube-mp36.p.rapidapi.com/dl` with 6-attempt `processing` retry loop), `cobalt`, or `custom`.
    - Endpoints: `GET /health`, `POST /api/download` (Bearer `API_PIN` auth, CORS allowlist via comma-separated `ALLOWED_ORIGIN`), `GET /proxy` (HMAC-SHA256 signed 15-min TTL with SSRF checks).
    - Live Worker env vars configured in Cloudflare Dashboard: `ALLOWED_ORIGIN`, `API_PIN` (Secret), `UPSTREAM_MODE=rapidapi`, `UPSTREAM_API_URL`, `UPSTREAM_RAPIDAPI_HOST`, `UPSTREAM_API_KEY` (Secret).

## 2. Performance Baselines (`v1.9.8`)

- Bundled & minified payload: `dist/app.min.js` (~108 KB raw / ~33 KB gzip), `dist/styles.min.css` (~43.5 KB raw / ~8.9 KB gzip), `sw.js` (~3.7 KB raw / ~1.6 KB gzip), `index.html` (~45.7 KB raw / ~10.1 KB gzip) — **~53.6 KB gzip total**.
- Startup: 1 IndexedDB transaction + 2 code asset requests (`styles.min.css`, `app.min.js`).
- GPU audit command (must stay empty):
  ```powershell
  Select-String -Path D:\dev\aura-music-pwa\css\styles.css -Pattern "backdrop-filter|filter:|@keyframes|animation:" -CaseSensitive:$false
  ```
