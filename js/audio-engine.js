// Bulletproof HTML5 Audio Engine + Lazy 5-Band Web Audio EQ & Analyser + Media Session API + Sleep Timer + A-B Loop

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
    this.audio.preload = 'auto';
    this.audio.playsInline = true;
    this.audio.setAttribute('playsinline', '');
    this.audio.setAttribute('webkit-playsinline', '');

    this.currentObjectUrl = null;
    this.currentTrack = null;

    // Web Audio API (lazily connected when user activates EQ / Visualizer)
    this.audioCtx = null;
    this.sourceNode = null;
    this.filters = [];
    this.analyser = null;
    this.gainNode = null;
    this.freqData = null;
    this.dspActive = false;
    this.eqGains = [0, 0, 0, 0, 0];
    this.eqPreset = 'flat';

    // Volume & playback rate
    this.baseVolume = 1;
    this.playbackRate = 1;

    // Sleep timer state
    this.sleepTimerMode = 'off'; // 'off' | 'countdown' | 'end-of-track'
    this.sleepEndTime = 0;
    this.sleepInterval = null;

    // A-B Loop
    this.loopA = null;
    this.loopB = null;

    this._bindAudioEvents();
    this._bindMediaSession();

    // Auto-resume AudioContext when returning to foreground on iPhone
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.audioCtx && this.audioCtx.state === 'suspended' && !this.audio.paused) {
        this.audioCtx.resume().catch(() => {});
      }
    });
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _bindAudioEvents() {
    this.audio.addEventListener('play', () => {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      this._updateMediaSessionPlaybackState();
      this._emit('play');
    });

    this.audio.addEventListener('pause', () => {
      this._updateMediaSessionPlaybackState();
      this._emit('pause');
    });

    this.audio.addEventListener('timeupdate', () => {
      const t = this.audio.currentTime;
      // Handle A-B loop
      if (this.loopA !== null && this.loopB !== null && this.loopB > this.loopA + 0.3) {
        if (t >= this.loopB) {
          this.audio.currentTime = this.loopA;
        }
      }
      this._emit('timeupdate', {
        currentTime: this.audio.currentTime,
        duration: this.duration
      });
    });

    this.audio.addEventListener('loadedmetadata', () => {
      this._updatePositionState();
      this._emit('loadedmetadata', { duration: this.duration });
    });

    this.audio.addEventListener('durationchange', () => {
      this._updatePositionState();
    });

    this.audio.addEventListener('ended', () => {
      if (this.sleepTimerMode === 'end-of-track') {
        this.clearSleepTimer();
        this.pause();
        this._emit('sleeptimer-triggered');
        return;
      }
      this._emit('ended');
    });

    this.audio.addEventListener('error', () => {
      this._emit('error', { error: this.audio.error });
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

    safeAction('play', () => this.play());
    safeAction('pause', () => this.pause());
    safeAction('previoustrack', () => this._emit('action-prev'));
    safeAction('nexttrack', () => this._emit('action-next'));
    safeAction('seekbackward', (details) => {
      this.seekBy(-(details?.seekOffset || 15));
    });
    safeAction('seekforward', (details) => {
      this.seekBy(details?.seekOffset || 15);
    });
    safeAction('seekto', (details) => {
      if (typeof details?.seekTime === 'number') {
        this.seek(details.seekTime);
      }
    });
    safeAction('stop', () => {
      this.pause();
      this.seek(0);
    });
  }

  _updateMediaSessionMetadata(track) {
    if (!('mediaSession' in navigator) || !track) return;
    try {
      const artwork = [];
      if (track.coverDataUrl) {
        artwork.push({ src: track.coverDataUrl, sizes: '512x512', type: 'image/jpeg' });
      } else {
        artwork.push(
          { src: new URL('./icons/icon-192.png', window.location.href).href, sizes: '192x192', type: 'image/png' },
          { src: new URL('./icons/icon-512.png', window.location.href).href, sizes: '512x512', type: 'image/png' }
        );
      }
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

  get duration() {
    const d = this.audio.duration;
    if (Number.isFinite(d) && d > 0) return d;
    return this.currentTrack?.duration || 0;
  }

  async loadTrack(track, blob, { autoPlay = true, startAt = 0 } = {}) {
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }

    this.currentTrack = track;
    this.clearABLoop();
    this.currentObjectUrl = URL.createObjectURL(blob);
    this.audio.src = this.currentObjectUrl;
    this.audio.playbackRate = this.playbackRate;
    this.audio.volume = this.baseVolume;
    this.audio.load();

    this._updateMediaSessionMetadata(track);

    if (startAt > 0) {
      const setStart = () => {
        if (Number.isFinite(this.audio.duration) && startAt < this.audio.duration) {
          this.audio.currentTime = startAt;
        }
        this.audio.removeEventListener('loadedmetadata', setStart);
      };
      this.audio.addEventListener('loadedmetadata', setStart);
    }

    if (autoPlay) {
      await this.play();
    }
  }

  async play() {
    if (!this.audio.src) return false;
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => {});
    }
    try {
      await this.audio.play();
      return true;
    } catch (err) {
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
    const clamped = Math.max(0, Math.min(dur > 0 ? dur : seconds, seconds));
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
    this.audio.volume = v;
    if (this.gainNode && this.audioCtx) {
      this.gainNode.gain.setTargetAtTime(1, this.audioCtx.currentTime, 0.02);
    }
    this._emit('volumechange', { volume: v });
  }

  setPlaybackRate(rate) {
    const r = Math.max(0.5, Math.min(2.0, Number(rate) || 1));
    this.playbackRate = r;
    this.audio.playbackRate = r;
    this._updatePositionState();
    this._emit('ratechange', { playbackRate: r });
  }

  // Lazy Web Audio DSP Graph (5-band EQ + FFT Analyser)
  enableDSP() {
    if (this.dspActive) {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      return true;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;

    try {
      this.audioCtx = new Ctx();
      this.sourceNode = this.audioCtx.createMediaElementSource(this.audio);
      this.filters = EQ_BANDS.map((band, i) => {
        const filter = this.audioCtx.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.freq;
        if (band.q) filter.Q.value = band.q;
        filter.gain.value = this.eqGains[i] || 0;
        return filter;
      });
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.82;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = 1;

      let prev = this.sourceNode;
      for (const f of this.filters) {
        prev.connect(f);
        prev = f;
      }
      prev.connect(this.analyser);
      this.analyser.connect(this.gainNode);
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

  getFrequencyData() {
    if (!this.dspActive || !this.analyser || !this.freqData) return null;
    this.analyser.getByteFrequencyData(this.freqData);
    return this.freqData;
  }

  // Sleep Timer
  setSleepTimerMinutes(minutes) {
    this.clearSleepTimer();
    if (!minutes || minutes <= 0) return;

    this.sleepTimerMode = 'countdown';
    this.sleepEndTime = Date.now() + minutes * 60 * 1000;
    this._emit('sleeptimer-update', this.getSleepTimerState());

    this.sleepInterval = setInterval(() => {
      const remainingMs = this.sleepEndTime - Date.now();
      if (remainingMs <= 0) {
        this.clearSleepTimer();
        this.pause();
        this.audio.volume = this.baseVolume;
        this._emit('sleeptimer-triggered');
        return;
      }
      // Smooth 5-second volume fade out before stopping
      if (remainingMs <= 5000 && this.isPlaying) {
        this.audio.volume = Math.max(0.02, this.baseVolume * (remainingMs / 5000));
      }
      this._emit('sleeptimer-update', this.getSleepTimerState());
    }, 500);
  }

  setSleepTimerEndOfTrack() {
    this.clearSleepTimer();
    this.sleepTimerMode = 'end-of-track';
    this._emit('sleeptimer-update', this.getSleepTimerState());
  }

  clearSleepTimer() {
    if (this.sleepInterval) {
      clearInterval(this.sleepInterval);
      this.sleepInterval = null;
    }
    this.sleepTimerMode = 'off';
    this.sleepEndTime = 0;
    this.audio.volume = this.baseVolume;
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
    this._emit('abloop-change', { loopA: this.loopA, loopB: this.loopB });
  }

  setLoopPointB(time = this.currentTime) {
    if (this.loopA === null) {
      this.loopA = 0;
    }
    if (time > this.loopA + 0.3) {
      this.loopB = time;
      this.audio.currentTime = this.loopA;
      this._emit('abloop-change', { loopA: this.loopA, loopB: this.loopB });
    }
  }

  clearABLoop() {
    this.loopA = null;
    this.loopB = null;
    this._emit('abloop-change', { loopA: null, loopB: null });
  }
}
