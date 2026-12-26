// Bulletproof HTML5 Audio Engine + Lazy 5-Band Web Audio EQ + Media Session API + Sleep Timer + A-B Loop

export const EQ_BANDS = [
  { freq: 60, label: '60Hz', name: 'Bass', type: 'lowshelf' },
  { freq: 230, label: '230Hz', name: 'Trầm ấm', type: 'peaking', q: 1.1 },
  { freq: 910, label: '910Hz', name: 'Giọng hát', type: 'peaking', q: 1.1 },
  { freq: 3600, label: '3.6kHz', name: 'Sáng rõ', type: 'peaking', q: 1.1 },
  { freq: 12000, label: '12kHz', name: 'Treble', type: 'highshelf' }
];

export const EQ_PRESETS = {
  flat: { label: 'Cân bằng', gains: [0, 0, 0, 0, 0] },
  bass: { label: 'Tăng Bass', gains: [7, 4, -1, 1, 2] },
  vocal: { label: 'Giọng hát', gains: [-2, 1, 5, 4, 1] },
  pop: { label: 'Pop', gains: [2, 1, 3, 2, 3] },
  rock: { label: 'Rock', gains: [5, 2, -1, 3, 5] },
  jazz: { label: 'Jazz / Acoustic', gains: [3, 2, 1, 3, 2] },
  chill: { label: 'Chill / Lo-Fi', gains: [4, 2, 0, -2, -3] },
  electronic: { label: 'EDM / Điện tử', gains: [6, 3, -2, 3, 5] }
};

export class AudioEngine extends EventTarget {
  constructor(audioElement) {
    super();
    this.audio = audioElement;
    this.currentObjectUrl = null;
    this.currentSourceUrl = null;
    this.currentTrack = null;
    this._setupAudioElement(this.audio);

    // Web Audio API (lazily connected when user activates 5-band EQ)
    this.audioCtx = null;
    this.sourceNode = null;
    this.filters = [];
    this.gainNode = null;
    this.dspActive = false;
    this.eqGains = [0, 0, 0, 0, 0];
    this.eqPreset = 'flat';

    // Volume & playback rate
    this.baseVolume = 1;
    this.playbackRate = 1;
    // iOS Safari ignores audio.volume (hardware buttons only) — detect it once
    this.canSetVolume = AudioEngine.detectVolumeSupport();

    // iOS autoplay unlock & background transition state
    this.isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    this.activated = false;
    this._unlocking = false;
    this._switching = false;
    this._switchTimer = null;
    this._loadToken = 0;
    this._preEndToken = -1;
    this._preEndTimer = null;
    this._stallTimer = null;
    this._stallSnapTime = -1;
    this._stallRetries = 0;
    this._lastGoodTime = 0;
    this._nativeLoopRequested = false;
    this._ctxResumeTimer = null;
    this._msBound = false;
    this._msStabilizedToken = -1;
    this._msStabilizeTimer = null;
    this._msRebindTimer = null;
    this._msPendingRebind = false;
    this._playingStartTime = 0;
    this._playingAtMs = 0;
    this._lastPosSyncAt = 0;
    this.artworkUrl = null;

    // Sleep timer state
    this.sleepTimerMode = 'off'; // 'off' | 'countdown' | 'end-of-track'
    this.sleepEndTime = 0;
    this.sleepInterval = null;
    this._sleepLastSec = -1;
    this._suspendTimer = null;

    // A-B Loop
    this.loopA = null;
    this.loopB = null;

    this._setPlaybackAudioSession();
    this._bindAudioEvents(this.audio);

    // Keep audio session & Lock Screen controls alive across lock/unlock & foreground transitions
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this._clearPreEndTimer();
      }
      if (this.audioCtx && (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') && !this.audio.paused) {
        this._scheduleCtxResume(0);
      }
      if (document.hidden && this._msPendingRebind) {
        // Never leave MediaSession handlers cleared if screen locks during a 2-step flush
        this._clearMediaSessionRebindTimer();
        this._bindMediaSession();
      }
      if (!this.currentTrack) return;
      if (!this.audio.paused) {
        this._setPlaybackAudioSession();
        if (!document.hidden) {
          this._flushMediaSessionRemoteCommands();
        } else {
          this._bindMediaSession();
          this._updateMediaSessionMetadata(this.currentTrack);
          this._updateMediaSessionPlaybackState();
        }
      } else if (!document.hidden && this._msBound) {
        this._setPlaybackAudioSession();
        this._updateMediaSessionPlaybackState();
      }
    });

    window.addEventListener('pageshow', (e) => {
      if (e.persisted && this.currentTrack && !this.audio.paused) {
        this._setPlaybackAudioSession();
        this._flushMediaSessionRemoteCommands();
      }
    });
  }

  _setupAudioElement(el) {
    el.preload = 'auto';
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
    el.setAttribute('x-webkit-airplay', 'allow');
  }

  // Tell iOS 16.4+ WebKit to treat this PWA as a dedicated background music player
  _setPlaybackAudioSession() {
    if ('audioSession' in navigator) {
      try {
        if (navigator.audioSession.type !== 'playback') {
          navigator.audioSession.type = 'playback';
        }
      } catch {
        // Ignore on unsupported engines
      }
    }
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  static detectVolumeSupport() {
    try {
      const probe = document.createElement('audio');
      probe.volume = 0.5;
      return Math.abs(probe.volume - 0.5) < 0.01;
    } catch {
      return false;
    }
  }

  // Effective volume path: element volume where supported, otherwise the Web Audio gain node (iOS + DSP)
  _applyVolume(v) {
    if (this.canSetVolume) {
      this.audio.volume = v;
    } else if (this.gainNode && this.audioCtx) {
      this.gainNode.gain.setTargetAtTime(v, this.audioCtx.currentTime, 0.02);
    }
  }

  get volumeControllable() {
    return this.canSetVolume || this.dspActive;
  }

  /**
   * Must be called synchronously inside a user gesture (tap) handler BEFORE any await.
   * iOS only allows programmatic play() on a media element that was first played from a gesture;
   * starting a track after an IndexedDB read would otherwise be blocked.
   */
  unlock() {
    this._setPlaybackAudioSession();
    if (this.activated) return;
    this.activated = true;
    const token = this._loadToken;
    this._unlocking = true;
    this.audio.muted = true;
    if (!this.audio.src) {
      this.audio.src = AudioEngine.silentUrl();
    }
    let p;
    try {
      p = this.audio.play();
    } catch {
      p = Promise.reject();
    }
    Promise.resolve(p)
      .then(() => {
        if (this._loadToken === token) this.audio.pause();
      })
      .catch(() => {
        if (this._loadToken === token) this.activated = false;
      })
      .finally(() => {
        if (this._loadToken === token) {
          this.audio.muted = false;
          this._unlocking = false;
        }
      });
  }

  static silentUrl() {
    if (!AudioEngine._silent) {
      const samples = 800; // 0.1s @ 8kHz, 8-bit mono
      const buf = new ArrayBuffer(44 + samples);
      const v = new DataView(buf);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); v.setUint32(4, 36 + samples, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true);
      v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, samples, true);
      for (let i = 0; i < samples; i++) v.setUint8(44 + i, 128);
      AudioEngine._silent = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }
    return AudioEngine._silent;
  }

  _clearSwitching() {
    this._switching = false;
    if (this._switchTimer) {
      clearTimeout(this._switchTimer);
      this._switchTimer = null;
    }
  }

  _clearPreEndTimer() {
    if (this._preEndTimer) {
      clearTimeout(this._preEndTimer);
      this._preEndTimer = null;
    }
  }

  _clearStallWatchdog() {
    if (this._stallTimer) {
      clearTimeout(this._stallTimer);
      this._stallTimer = null;
    }
    this._stallSnapTime = -1;
  }

  _clearCtxResumeTimer() {
    if (this._ctxResumeTimer) {
      clearTimeout(this._ctxResumeTimer);
      this._ctxResumeTimer = null;
    }
  }

  _scheduleCtxResume(attempt = 0) {
    this._clearCtxResumeTimer();
    if (!this.audioCtx || this.audio.paused) return;
    if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
      this.audioCtx.resume().catch(() => {});
      if (attempt < 2) {
        const delay = attempt === 0 ? 400 : 1200;
        this._ctxResumeTimer = setTimeout(() => {
          this._ctxResumeTimer = null;
          this._scheduleCtxResume(attempt + 1);
        }, delay);
      }
    }
  }

  _syncNativeLoop() {
    const abActive = this.loopA !== null && this.loopB !== null && this.loopB > this.loopA + 0.3;
    this.audio.loop = Boolean(
      this._nativeLoopRequested &&
      this.sleepTimerMode !== 'end-of-track' &&
      !abActive
    );
  }

  setNativeLoop(enabled) {
    this._nativeLoopRequested = Boolean(enabled);
    this._syncNativeLoop();
  }

  _triggerPreEnd(token) {
    if (
      token !== this._loadToken ||
      this.audio.paused ||
      !this.currentTrack ||
      this.audio.loop ||
      this._preEndToken === this._loadToken
    ) {
      return;
    }
    this._preEndToken = this._loadToken;
    this._clearPreEndTimer();
    if (this.sleepTimerMode === 'end-of-track') {
      this.clearSleepTimer();
      this.pause();
      this._emit('sleeptimer-triggered');
    } else {
      this._emit('ended');
    }
  }

  _armStallWatchdog(reason) {
    if (
      this._stallTimer ||
      this.audio.paused ||
      this.audio.ended ||
      this._switching ||
      this._unlocking ||
      !this.currentSourceUrl ||
      this._stallRetries >= 2
    ) {
      return;
    }
    const token = this._loadToken;
    const snapTime = this.audio.currentTime || 0;
    this._stallSnapTime = snapTime;
    this._stallTimer = setTimeout(() => {
      this._stallTimer = null;
      if (
        token !== this._loadToken ||
        this.audio.paused ||
        this.audio.ended ||
        this._switching ||
        this._unlocking
      ) {
        return;
      }
      const nowTime = this.audio.currentTime || 0;
      const stuck = Math.abs(nowTime - snapTime) < 0.05;
      if (!stuck) return;
      this._stallRetries++;
      const resumeAt = Math.max(nowTime, this._lastGoodTime || 0);
      this._emit('stall-recover', { currentTime: resumeAt, attempt: this._stallRetries, reason });
    }, 4000);
  }

  _clearMediaSessionRebindTimer() {
    if (this._msRebindTimer) {
      clearTimeout(this._msRebindTimer);
      this._msRebindTimer = null;
    }
    this._msPendingRebind = false;
  }

  _clearMediaSessionTimers() {
    if (this._msStabilizeTimer) {
      clearTimeout(this._msStabilizeTimer);
      this._msStabilizeTimer = null;
    }
    this._clearMediaSessionRebindTimer();
  }

  // Force iOS WebKit's RemoteCommandListener (m_supportedCommands) to flush fresh
  // Next/Prev registrations to MPRemoteCommandCenter AFTER AVAudioSession is live.
  _flushMediaSessionRemoteCommands() {
    if (!('mediaSession' in navigator) || !this.currentTrack || this.audio.paused) return;
    this._setPlaybackAudioSession();
    const ms = navigator.mediaSession;
    if (document.hidden) {
      // Synchronous toggle (no timer while hidden) so handlers can never be left null on lock
      this._clearMediaSessionRebindTimer();
      try { ms.setActionHandler('previoustrack', null); } catch {}
      try { ms.setActionHandler('nexttrack', null); } catch {}
      this._bindMediaSession();
      this._updateMediaSessionMetadata(this.currentTrack);
      this._updateMediaSessionPlaybackState();
      return;
    }
    this._clearMediaSessionRebindTimer();
    const token = this._loadToken;
    this._msPendingRebind = true;
    try { ms.setActionHandler('previoustrack', null); } catch {}
    try { ms.setActionHandler('nexttrack', null); } catch {}
    this._msRebindTimer = setTimeout(() => {
      this._msRebindTimer = null;
      this._msPendingRebind = false;
      if (this._loadToken !== token || !this.currentTrack) return;
      this._setPlaybackAudioSession();
      this._bindMediaSession();
      this._updateMediaSessionMetadata(this.currentTrack);
      this._updateMediaSessionPlaybackState();
    }, 50);
  }

  _stabilizeMediaSessionForCurrentTrack() {
    if (this._msStabilizedToken === this._loadToken) return;
    if (this._msStabilizeTimer) {
      clearTimeout(this._msStabilizeTimer);
      this._msStabilizeTimer = null;
    }
    if (!this.currentTrack || this.audio.paused) return;
    this._msStabilizedToken = this._loadToken;
    this._flushMediaSessionRemoteCommands();
  }

  _cancelSuspendAudioCtx() {
    if (this._suspendTimer) {
      clearTimeout(this._suspendTimer);
      this._suspendTimer = null;
    }
  }

  _scheduleSuspendAudioCtx() {
    this._cancelSuspendAudioCtx();
    // Never auto-suspend AudioContext on iOS: WebKit blocks resume() from Lock Screen
    if (this.isIOS || !this.audioCtx || this.audioCtx.state !== 'running') return;
    this._suspendTimer = setTimeout(() => {
      this._suspendTimer = null;
      if (this.audio.paused && this.audioCtx && this.audioCtx.state === 'running') {
        this.audioCtx.suspend().catch(() => {});
      }
    }, 2500);
  }

  _bindAudioEvents(el) {
    el.addEventListener('play', () => {
      if (el !== this.audio || this._unlocking) return;
      this._cancelSuspendAudioCtx();
      this._setPlaybackAudioSession();
      if (this.audioCtx && (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted')) {
        this.audioCtx.resume().catch(() => {});
      }
      if (this._msBound) {
        this._updateMediaSessionMetadata(this.currentTrack);
        this._updateMediaSessionPlaybackState();
      }
      this._emit('play');
    });

    el.addEventListener('playing', () => {
      if (el !== this.audio || this._unlocking) return;
      this._clearSwitching();
      this._clearStallWatchdog();
      this._stallRetries = 0;
      const dur = this.duration;
      if (this._preEndToken === this._loadToken && (!Number.isFinite(dur) || dur <= 0 || this.audio.currentTime < dur - 2)) {
        this._preEndToken = -1;
      }
      this._cancelSuspendAudioCtx();
      this._scheduleCtxResume(0);
      this._playingStartTime = this.audio.currentTime || 0;
      this._playingAtMs = Date.now();
      // First MediaSession bind happens on 'playing' (after iOS AVAudioSession & audio output activate)
      this._setPlaybackAudioSession();
      this._clearMediaSessionRebindTimer();
      this._bindMediaSession();
      this._updateMediaSessionMetadata(this.currentTrack);
      this._updateMediaSessionPlaybackState();
      if (this._msStabilizedToken !== this._loadToken) {
        if (this._msStabilizeTimer) clearTimeout(this._msStabilizeTimer);
        const token = this._loadToken;
        this._msStabilizeTimer = setTimeout(() => {
          this._msStabilizeTimer = null;
          if (this._loadToken === token) this._stabilizeMediaSessionForCurrentTrack();
        }, 350);
      }
    });

    el.addEventListener('pause', () => {
      if (el !== this.audio || this._unlocking || this._switching) return;
      this._clearPreEndTimer();
      this._clearStallWatchdog();
      this._clearCtxResumeTimer();
      if (this._msPendingRebind) {
        this._clearMediaSessionRebindTimer();
        this._bindMediaSession();
      }
      this._scheduleSuspendAudioCtx();
      this._updateMediaSessionPlaybackState();
      this._emit('pause');
    });

    el.addEventListener('stalled', () => {
      if (el !== this.audio || this._unlocking) return;
      this._armStallWatchdog('stalled');
    });

    el.addEventListener('waiting', () => {
      if (el !== this.audio || this._unlocking) return;
      this._armStallWatchdog('waiting');
    });

    el.addEventListener('timeupdate', () => {
      if (el !== this.audio || this._unlocking) return;
      const t = this.audio.currentTime;
      const dur = this.duration;
      if (!this.audio.paused && this.currentTrack) {
        if (Number.isFinite(t) && t > 0.25) {
          this._lastGoodTime = t;
          if (this._stallTimer && Math.abs(t - this._stallSnapTime) >= 0.08) {
            this._clearStallWatchdog();
          }
        }
        // Trigger one-shot stabilization flush once at least 0.15s of real audio has elapsed since 'playing'
        if (
          this._msStabilizedToken !== this._loadToken &&
          this._playingAtMs > 0 &&
          Number.isFinite(this.audio.duration) &&
          this.audio.duration > 0 &&
          (Math.abs(t - this._playingStartTime) >= 0.15 || Date.now() - this._playingAtMs >= 300)
        ) {
          this._stabilizeMediaSessionForCurrentTrack();
        } else if (Date.now() - this._lastPosSyncAt >= 5000) {
          this._updatePositionState();
        }
      }
      // Handle A-B loop
      if (this.loopA !== null && this.loopB !== null && this.loopB > this.loopA + 0.3) {
        if (t >= this.loopB) {
          this.audio.currentTime = this.loopA;
        }
      } else if (
        document.hidden &&
        !this.audio.paused &&
        !this.audio.loop &&
        this.currentTrack &&
        this._preEndToken !== this._loadToken &&
        Number.isFinite(dur) && dur > 5
      ) {
        const rate = this.audio.playbackRate || 1;
        const realRem = (dur - t) / rate;
        if (realRem <= 0.5 && realRem > 0) {
          // Proactive pre-end transition while screen is locked: prevents iOS WebKit
          // from tearing down the background audio session when a track hits natural 'ended'.
          this._triggerPreEnd(this._loadToken);
          return;
        }
        if (realRem <= 1.65 && realRem > 0.5 && !this._preEndTimer) {
          // Under 1Hz iOS background timeupdate throttling, arm a short precision timer
          // targeting ~0.3s before EOF (scaled by playbackRate) so natural 'ended' is caught 100%.
          const token = this._loadToken;
          const waitMs = Math.max(40, Math.round((realRem - 0.3) * 1000));
          this._preEndTimer = setTimeout(() => {
            this._preEndTimer = null;
            this._triggerPreEnd(token);
          }, waitMs);
        }
      }
      this._emit('timeupdate', {
        currentTime: this.audio.currentTime,
        duration: dur
      });
    });

    el.addEventListener('loadedmetadata', () => {
      if (el !== this.audio || this._unlocking) return;
      if (!this.audio.paused) {
        this._updatePositionState();
      }
      this._emit('loadedmetadata', { duration: this.duration });
    });

    el.addEventListener('durationchange', () => {
      if (el !== this.audio) return;
      if (!this.audio.paused) {
        this._updatePositionState();
      }
    });

    el.addEventListener('ended', () => {
      if (el !== this.audio || this._unlocking || !this.currentTrack) return;
      this._clearPreEndTimer();
      this._clearStallWatchdog();
      if (this._preEndToken === this._loadToken) return; // already transitioned proactively
      if (this.sleepTimerMode === 'end-of-track') {
        this.clearSleepTimer();
        this.pause();
        this._emit('sleeptimer-triggered');
        return;
      }
      this._emit('ended');
    });

    el.addEventListener('error', () => {
      if (el !== this.audio || this._unlocking || !this.currentSourceUrl) return;
      const wasPlaying = !this.audio.paused || this._switching;
      this._clearSwitching();
      this._clearPreEndTimer();
      this._clearStallWatchdog();
      const resumeAt = Math.max(this.audio.currentTime || 0, this._lastGoodTime || 0);
      this._emit('error', { error: this.audio.error, currentTime: resumeAt, wasPlaying });
    });
  }

  _bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeAction = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported actions
      }
    };

    const keepSessionWarm = () => {
      this._setPlaybackAudioSession();
      if (this.audioCtx && (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted')) {
        this.audioCtx.resume().catch(() => {});
      }
    };

    // Important for iOS Lock Screen: DO NOT register 'seekbackward', 'seekforward', or 'stop'
    // — keeping strictly play/pause/previoustrack/nexttrack/seekto prevents 10s-skip fallback & command conflicts!
    safeAction('play', () => {
      keepSessionWarm();
      this.play();
    });
    safeAction('pause', () => this.pause());
    safeAction('previoustrack', () => {
      keepSessionWarm();
      this._emit('action-prev');
    });
    safeAction('nexttrack', () => {
      keepSessionWarm();
      this._emit('action-next');
    });
    safeAction('seekto', (details) => {
      if (typeof details?.seekTime === 'number') {
        this.seek(details.seekTime);
      }
    });
    this._msBound = true;
    this._msPendingRebind = false;
  }

  _updateMediaSessionMetadata(track, artworkUrl = this.artworkUrl) {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      const artwork = [];
      if (artworkUrl) {
        const mime = artworkUrl.startsWith('data:image/webp')
          ? 'image/webp'
          : artworkUrl.startsWith('data:image/png')
            ? 'image/png'
            : 'image/jpeg';
        artwork.push({ src: artworkUrl, sizes: '512x512', type: mime });
      }
      artwork.push(
        { src: new URL('./icons/icon-192.png', window.location.href).href, sizes: '192x192', type: 'image/png' },
        { src: new URL('./icons/icon-512.png', window.location.href).href, sizes: '512x512', type: 'image/png' }
      );
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || 'Aura Music',
        artist: track.artist || 'Nghệ sĩ chưa rõ',
        album: track.album || 'Aura Music',
        artwork
      });
    } catch {
      // Ignore MediaMetadata errors on older engines
    }
  }

  _updateMediaSessionPlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = this.audio.paused ? 'paused' : 'playing';
      this._updatePositionState();
    } catch {
      // Ignore
    }
  }

  _updatePositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const dur = this.duration;
    const pos = this.audio.currentTime;
    if (Number.isFinite(dur) && dur > 0 && Number.isFinite(pos) && pos >= 0 && pos <= dur) {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: this.audio.playbackRate || 1,
          position: pos
        });
        this._lastPosSyncAt = Date.now();
      } catch {
        // Ignore
      }
    }
  }

  get isPlaying() {
    return !this.audio.paused && !this.audio.ended;
  }

  get currentTime() {
    return this.audio.currentTime || 0;
  }

  get lastGoodTime() {
    return this._lastGoodTime || this.audio.currentTime || 0;
  }

  get duration() {
    const d = this.audio.duration;
    if (Number.isFinite(d) && d > 0) return d;
    return this.currentTrack?.duration || 0;
  }

  setArtwork(track, url) {
    this.artworkUrl = url || null;
    if (track && this.currentTrack && track.id === this.currentTrack.id && (this._msBound || !this.audio.paused)) {
      this._updateMediaSessionMetadata(track, this.artworkUrl);
      this._updateMediaSessionPlaybackState();
    }
  }

  // Synchronous source loader: zero await between ended/tap/LockScreen and audio.play()
  loadTrackUrl(track, url, { autoPlay = true, startAt = 0, artworkUrl = null, isBlob = false } = {}) {
    this._loadToken++;
    this._preEndToken = -1;
    this._clearPreEndTimer();
    this._clearStallWatchdog();
    this._stallRetries = 0;
    this._lastGoodTime = startAt > 0 ? startAt : 0;
    this._msStabilizedToken = -1;
    this._playingAtMs = 0;
    this._clearMediaSessionTimers();
    this._unlocking = false;
    this._setPlaybackAudioSession();
    this.audio.muted = false;

    // Guard against transient 'pause' event fired when swapping src during background track switches
    this._clearSwitching();
    if (autoPlay) {
      this._switching = true;
      this._switchTimer = setTimeout(() => { this._switching = false; this._switchTimer = null; }, 2500);
    }

    const prevBlobUrl = this.currentObjectUrl;
    this.currentObjectUrl = isBlob ? url : null;
    this.currentSourceUrl = url;

    this.currentTrack = track;
    this.artworkUrl = artworkUrl;
    this.clearABLoop();
    this._syncNativeLoop();

    this.audio.src = url;
    this.audio.playbackRate = this.playbackRate;
    this._applyVolume(this.baseVolume);

    if (prevBlobUrl && prevBlobUrl !== url) {
      // Delay revoking previous blob slightly so iOS finishes releasing its old media buffer
      setTimeout(() => URL.revokeObjectURL(prevBlobUrl), 2500);
    }

    if (autoPlay) {
      if (this._msBound) {
        this._bindMediaSession();
      }
      this._updateMediaSessionMetadata(track);
      if ('mediaSession' in navigator) {
        try { navigator.mediaSession.playbackState = 'playing'; } catch {}
      }
    }

    if (startAt > 0) {
      const targetEl = this.audio;
      const token = this._loadToken;
      let applied = false;
      const cleanup = () => {
        targetEl.removeEventListener('loadedmetadata', setStart);
        targetEl.removeEventListener('canplay', setStart);
      };
      const setStart = () => {
        if (applied || token !== this._loadToken || targetEl !== this.audio) {
          cleanup();
          return;
        }
        if (Number.isFinite(targetEl.duration) && targetEl.duration > 0) {
          const clampedStart = Math.min(startAt, Math.max(0, targetEl.duration - 0.5));
          if (clampedStart <= 0 || Math.abs(targetEl.currentTime - clampedStart) <= 0.35) {
            applied = true;
            cleanup();
          } else if (!targetEl.seekable || targetEl.seekable.length > 0) {
            try { targetEl.currentTime = clampedStart; } catch {}
            if (Math.abs(targetEl.currentTime - clampedStart) <= 1.0) {
              applied = true;
              cleanup();
            }
          }
        }
      };
      if (targetEl.readyState >= 1) {
        setStart();
      }
      if (!applied) {
        targetEl.addEventListener('loadedmetadata', setStart);
        targetEl.addEventListener('canplay', setStart);
      }
    }

    if (autoPlay) {
      return this.play();
    }
    this.audio.load();
    return Promise.resolve(false);
  }

  async loadTrack(track, blob, { autoPlay = true, startAt = 0, artworkUrl = null } = {}) {
    const objectUrl = URL.createObjectURL(blob);
    return this.loadTrackUrl(track, objectUrl, { autoPlay, startAt, artworkUrl, isBlob: true });
  }

  async play() {
    if (!this.audio.src || !this.currentSourceUrl) return false;
    const token = this._loadToken;
    this._setPlaybackAudioSession();
    this._cancelSuspendAudioCtx();
    // Call play() first (synchronously within the gesture/ended/MediaSession tick); resume AudioContext in parallel
    const playPromise = this.audio.play();
    this._scheduleCtxResume(0);
    try {
      await playPromise;
      this.activated = true;
      return true;
    } catch (err) {
      // Ignore superseded play() rejections (e.g. rapid Next/Back track switches on Lock Screen)
      if (token !== this._loadToken || err?.name === 'AbortError') {
        return false;
      }
      this._clearSwitching();
      this._updateMediaSessionPlaybackState();
      this._emit('play-blocked', { error: err });
      return false;
    }
  }

  pause() {
    this.audio.pause();
  }

  async togglePlay() {
    if (this.isPlaying) {
      this.pause();
      return false;
    }
    return this.play();
  }

  seek(seconds) {
    const dur = this.duration;
    if (!Number.isFinite(seconds)) return;
    this._clearPreEndTimer();
    this._clearStallWatchdog();
    const clamped = Math.max(0, Math.min(dur > 0 ? dur : seconds, seconds));
    if (!Number.isFinite(dur) || dur <= 0 || clamped < dur - 2) {
      this._preEndToken = -1;
    }
    this._lastGoodTime = clamped;
    this.audio.currentTime = clamped;
    this._updatePositionState();
    this._emit('timeupdate', { currentTime: clamped, duration: dur });
  }

  seekBy(deltaSeconds) {
    this.seek(this.currentTime + deltaSeconds);
  }

  setVolume(val) {
    const v = Math.max(0, Math.min(1, Number(val)));
    this.baseVolume = v;
    this._applyVolume(v);
    this._emit('volumechange', { volume: v });
  }

  setPlaybackRate(rate) {
    const r = Math.max(0.5, Math.min(2.0, Number(rate) || 1));
    this.playbackRate = r;
    this.audio.playbackRate = r;
    this._clearPreEndTimer();
    this._updatePositionState();
    this._emit('ratechange', { playbackRate: r });
  }

  // Lazy Web Audio DSP Graph (5-band EQ)
  enableDSP() {
    this._cancelSuspendAudioCtx();
    if (this.dspActive) {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      return true;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;

    try {
      this._setPlaybackAudioSession();
      this.audioCtx = new Ctx();
      this.audioCtx.onstatechange = () => {
        this._scheduleCtxResume(0);
      };
      this.sourceNode = this.audioCtx.createMediaElementSource(this.audio);
      this.filters = EQ_BANDS.map((band, i) => {
        const filter = this.audioCtx.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.freq;
        if (band.q) filter.Q.value = band.q;
        filter.gain.value = this.eqGains[i] || 0;
        return filter;
      });

      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.canSetVolume ? 1 : this.baseVolume;

      let prev = this.sourceNode;
      for (const f of this.filters) {
        prev.connect(f);
        prev = f;
      }
      prev.connect(this.gainNode);
      this.gainNode.connect(this.audioCtx.destination);

      this.dspActive = true;
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      this._emit('dspchange', { active: true });
      return true;
    } catch {
      return false;
    }
  }

  // Truly detach Web Audio API by replacing <audio> with a clean native element
  // (restores rock-solid iOS background & lock-screen playback immediately without page reload!)
  disableDSP() {
    this._cancelSuspendAudioCtx();
    if (!this.dspActive) return true;
    const wasPlaying = this.isPlaying;
    const savedTime = this.currentTime;
    const savedSrc = this.currentSourceUrl;
    this._loadToken++;
    this._preEndToken = -1;
    this._lastGoodTime = savedTime;
    this._clearPreEndTimer();
    this._clearStallWatchdog();
    this._clearCtxResumeTimer();
    this._msStabilizedToken = -1;
    this._playingAtMs = 0;
    this._clearMediaSessionTimers();

    // Suppress transient 'pause' event on old element while swapping to clean native <audio>
    this._clearSwitching();
    if (wasPlaying) {
      this._switching = true;
      this._switchTimer = setTimeout(() => { this._switching = false; this._switchTimer = null; }, 2500);
    }

    try {
      this.audio.pause();
    } catch {}

    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
    }
    this.audioCtx = null;
    this.sourceNode = null;
    this.filters = [];
    this.gainNode = null;
    this.dspActive = false;

    const fresh = document.createElement('audio');
    fresh.id = this.audio.id || 'audio-player';
    this._setupAudioElement(fresh);
    if (this.audio.parentNode) {
      this.audio.parentNode.replaceChild(fresh, this.audio);
    }
    this.audio = fresh;
    this._bindAudioEvents(this.audio);
    this._syncNativeLoop();

    if (savedSrc) {
      this.audio.src = savedSrc;
      this.audio.playbackRate = this.playbackRate;
      this._applyVolume(this.baseVolume);
      const token = this._loadToken;
      let applied = false;
      const cleanup = () => {
        this.audio.removeEventListener('loadedmetadata', restorePos);
        this.audio.removeEventListener('canplay', restorePos);
      };
      const restorePos = () => {
        if (applied || token !== this._loadToken) {
          cleanup();
          return;
        }
        if (savedTime > 0 && Number.isFinite(this.audio.duration) && savedTime < this.audio.duration) {
          if (!this.audio.seekable || this.audio.seekable.length > 0) {
            try { this.audio.currentTime = savedTime; } catch {}
            if (Math.abs(this.audio.currentTime - savedTime) <= 1.0) {
              applied = true;
              cleanup();
            }
          }
        } else if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
          applied = true;
          cleanup();
        }
      };
      this.audio.addEventListener('loadedmetadata', restorePos);
      this.audio.addEventListener('canplay', restorePos);
      if (wasPlaying) {
        this.play();
      } else {
        this.audio.load();
      }
    }

    this._emit('dspchange', { active: false });
    return true;
  }

  setEqBand(index, gainDb, engageDsp = true) {
    const clamped = Math.max(-12, Math.min(12, Number(gainDb) || 0));
    this.eqGains[index] = clamped;
    this.eqPreset = 'custom';
    if (engageDsp && !this.dspActive && clamped !== 0) {
      this.enableDSP();
    }
    if (this.filters[index] && this.audioCtx) {
      this.filters[index].gain.setTargetAtTime(clamped, this.audioCtx.currentTime, 0.025);
    }
    this._emit('eqchange', { gains: [...this.eqGains], preset: this.eqPreset, dspActive: this.dspActive });
  }

  applyEqPreset(presetKey, engageDsp = true) {
    const preset = EQ_PRESETS[presetKey];
    if (!preset) return;
    this.eqPreset = presetKey;
    this.eqGains = [...preset.gains];
    const hasGain = this.eqGains.some((g) => g !== 0);
    if (engageDsp && hasGain && !this.dspActive) {
      this.enableDSP();
    }
    if (this.filters.length && this.audioCtx) {
      this.filters.forEach((f, i) => {
        f.gain.setTargetAtTime(this.eqGains[i], this.audioCtx.currentTime, 0.03);
      });
    }
    this._emit('eqchange', { gains: [...this.eqGains], preset: this.eqPreset, dspActive: this.dspActive });
  }

  // Sleep Timer (adaptive timeout: 1Hz during countdown, 4Hz only in final 6s fade-out)
  setSleepTimerMinutes(minutes) {
    this.clearSleepTimer();
    if (!minutes || minutes <= 0) return;

    this.sleepTimerMode = 'countdown';
    this.sleepEndTime = Date.now() + minutes * 60 * 1000;
    const initial = this.getSleepTimerState();
    this._sleepLastSec = initial.remainingSec;
    this._emit('sleeptimer-update', initial);

    const tick = () => {
      if (this.sleepTimerMode !== 'countdown') return;
      const remainingMs = this.sleepEndTime - Date.now();
      if (remainingMs <= 0) {
        this.clearSleepTimer();
        this.pause();
        this._applyVolume(this.baseVolume);
        this._emit('sleeptimer-triggered');
        return;
      }
      // Smooth 5-second volume fade out before stopping
      if (remainingMs <= 5000 && this.isPlaying) {
        this._applyVolume(Math.max(0.02, this.baseVolume * (remainingMs / 5000)));
      }
      const nextSec = Math.max(0, Math.ceil(remainingMs / 1000));
      if (nextSec !== this._sleepLastSec) {
        this._sleepLastSec = nextSec;
        this._emit('sleeptimer-update', { mode: 'countdown', remainingSec: nextSec });
      }
      const delay = remainingMs <= 6000
        ? 250
        : Math.min(1000, Math.max(250, (remainingMs % 1000) || 1000));
      this.sleepInterval = setTimeout(tick, delay);
    };

    const initRem = this.sleepEndTime - Date.now();
    this.sleepInterval = setTimeout(tick, initRem <= 6000 ? 250 : 1000);
  }

  setSleepTimerEndOfTrack() {
    this.clearSleepTimer();
    this.sleepTimerMode = 'end-of-track';
    this._syncNativeLoop();
    this._emit('sleeptimer-update', this.getSleepTimerState());
  }

  clearSleepTimer() {
    if (this.sleepInterval) {
      clearTimeout(this.sleepInterval);
      this.sleepInterval = null;
    }
    this._sleepLastSec = -1;
    this.sleepTimerMode = 'off';
    this.sleepEndTime = 0;
    this._syncNativeLoop();
    this._applyVolume(this.baseVolume);
    this._emit('sleeptimer-update', this.getSleepTimerState());
  }

  getSleepTimerState() {
    if (this.sleepTimerMode === 'countdown') {
      const remainingSec = Math.max(0, Math.ceil((this.sleepEndTime - Date.now()) / 1000));
      return { mode: 'countdown', remainingSec };
    }
    if (this.sleepTimerMode === 'end-of-track') {
      return { mode: 'end-of-track', remainingSec: 0 };
    }
    return { mode: 'off', remainingSec: 0 };
  }

  // A-B Loop
  setLoopPointA(time = this.currentTime) {
    this.loopA = time;
    if (this.loopB !== null && this.loopB <= this.loopA) {
      this.loopB = null;
    }
    this._syncNativeLoop();
    this._emit('abloop-change', { loopA: this.loopA, loopB: this.loopB });
  }

  setLoopPointB(time = this.currentTime) {
    if (this.loopA === null) {
      this.loopA = 0;
    }
    if (time > this.loopA + 0.3) {
      this.loopB = time;
      this.audio.currentTime = this.loopA;
      this._syncNativeLoop();
      this._emit('abloop-change', { loopA: this.loopA, loopB: this.loopB });
    }
  }

  clearABLoop() {
    this.loopA = null;
    this.loopB = null;
    this._syncNativeLoop();
    this._emit('abloop-change', { loopA: null, loopB: null });
  }
}
