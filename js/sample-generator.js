// Local offline musical demo track synthesizer (16-bit stereo PCM WAV)
// Allows testing all player features (seek, EQ, visualizer, karaoke lyrics, queue) without external URLs.

function encodeWavStereo(left, right, sampleRate) {
  const numSamples = left.length;
  const buffer = new ArrayBuffer(44 + numSamples * 4);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 4, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // PCM format
  view.setUint16(22, 2, true);  // Stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true); // byte rate
  view.setUint16(32, 4, true);  // block align
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 4, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    offset += 4;
  }
  return buffer;
}

function renderArtworkDataUrl(title, subtitle, c1, c2, c3) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  const grad = ctx.createLinearGradient(0, 0, 512, 512);
  grad.addColorStop(0, c1);
  grad.addColorStop(0.55, c2);
  grad.addColorStop(1, c3);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Glowing abstract vinyl rings
  ctx.save();
  ctx.translate(256, 236);
  for (let r = 190; r >= 65; r -= 26) {
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  const orb = ctx.createRadialGradient(-20, -25, 10, 0, 0, 95);
  orb.addColorStop(0, 'rgba(255,255,255,0.88)');
  orb.addColorStop(0.55, 'rgba(255,255,255,0.22)');
  orb.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = orb;
  ctx.beginPath();
  ctx.arc(0, 0, 95, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.font = '700 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(title, 256, 434);
  ctx.fillStyle = 'rgba(255,255,255,0.68)';
  ctx.font = '500 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(subtitle, 256, 468);

  return {
    full: canvas.toDataURL('image/jpeg', 0.88),
    thumb: (() => {
      const t = document.createElement('canvas');
      t.width = 144;
      t.height = 144;
      const tctx = t.getContext('2d');
      tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(canvas, 0, 0, 144, 144);
      return t.toDataURL('image/jpeg', 0.78);
    })()
  };
}

function synthAmbientTrack({ durationSec, chords, melody, bpm, bassGain, shimmer }) {
  const sampleRate = 22050;
  const total = Math.floor(durationSec * sampleRate);
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const beatDur = 60 / bpm;
  const chordDur = beatDur * 4;

  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const fadeIn = Math.min(1, t / 0.8);
    const fadeOut = Math.min(1, (durationSec - t) / 1.5);
    const masterEnv = fadeIn * fadeOut;

    const chordIdx = Math.floor(t / chordDur) % chords.length;
    const chord = chords[chordIdx];
    const chordLocalT = t % chordDur;
    const padEnv = Math.sin(Math.min(1, chordLocalT / 0.45) * Math.PI * 0.5) *
                   (0.75 + 0.25 * Math.cos((chordLocalT / chordDur) * Math.PI));

    let padL = 0;
    let padR = 0;
    for (let c = 0; c < chord.length; c++) {
      const f = chord[c];
      const w1 = Math.sin(2 * Math.PI * f * t);
      const w2 = Math.sin(2 * Math.PI * (f * 1.003) * t + 0.4) * 0.5;
      const harm = Math.sin(2 * Math.PI * f * 2 * t) * shimmer;
      padL += (w1 + harm) * 0.12;
      padR += (w2 + harm) * 0.12;
    }

    // Sub bass pulse
    const bassFreq = chord[0] * 0.5;
    const beatPhase = (t % beatDur) / beatDur;
    const kickEnv = Math.exp(-beatPhase * 9);
    const bass = Math.sin(2 * Math.PI * bassFreq * t) * bassGain * (0.55 + 0.45 * kickEnv);

    // Gentle rhodes / bell arpeggio
    const stepDur = beatDur * 0.5;
    const stepIdx = Math.floor(t / stepDur);
    const stepT = t - stepIdx * stepDur;
    const melFreq = melody[stepIdx % melody.length];
    const melEnv = Math.exp(-stepT * 5.2);
    const melTone = (
      Math.sin(2 * Math.PI * melFreq * t) +
      Math.sin(2 * Math.PI * melFreq * 2 * t) * 0.25 * Math.exp(-stepT * 9)
    ) * 0.16 * melEnv;

    const pan = Math.sin(t * 0.65) * 0.35;
    const sampleL = (padL * padEnv + bass + melTone * (0.5 - pan * 0.4)) * masterEnv;
    const sampleR = (padR * padEnv + bass + melTone * (0.5 + pan * 0.4)) * masterEnv;

    left[i] = Math.tanh(sampleL * 1.15);
    right[i] = Math.tanh(sampleR * 1.15);
  }

  return encodeWavStereo(left, right, sampleRate);
}

export function generateDemoTracks() {
  const art1 = renderArtworkDataUrl('Ánh Sáng Đêm', 'Aura Synth Studio', '#1d103a', '#7c1d6f', '#1c4d8a');
  const art2 = renderArtworkDataUrl('Sóng Biển Chiều', 'Aura Synth Studio', '#0b2239', '#0e6a85', '#2a225c');
  const track1Buffer = synthAmbientTrack({
    durationSec: 28,
    bpm: 86,
    bassGain: 0.28,
    shimmer: 0.18,
    chords: [
      [220.0, 261.63, 329.63, 392.0],  // Am7
      [174.61, 220.0, 261.63, 329.63], // Fmaj7
      [261.63, 329.63, 392.0, 493.88], // Cmaj7
      [196.0, 246.94, 293.66, 392.0]   // G6
    ],
    melody: [523.25, 659.25, 587.33, 493.88, 440.0, 523.25, 659.25, 783.99, 659.25, 587.33, 523.25, 440.0]
  });

  const track2Buffer = synthAmbientTrack({
    durationSec: 26,
    bpm: 96,
    bassGain: 0.25,
    shimmer: 0.24,
    chords: [
      [293.66, 349.23, 440.0, 523.25], // Dm7
      [233.08, 293.66, 349.23, 440.0], // Bbmaj7
      [261.63, 329.63, 392.0, 466.16], // C7
      [220.0, 261.63, 329.63, 440.0]   // Am
    ],
    melody: [587.33, 523.25, 440.0, 523.25, 698.46, 659.25, 587.33, 523.25, 440.0, 466.16, 523.25, 587.33]
  });

  return [
    {
      meta: {
        id: 'demo-aurora-night',
        title: 'Ánh Sáng Đêm (Demo)',
        artist: 'Aura Synth Studio',
        album: 'Midnight Sessions',
        year: '2026',
        duration: 28,
        mimeType: 'audio/wav',
        fileName: 'Anh-Sang-Dem-Demo.wav',
        fileSize: track1Buffer.byteLength,
        dateAdded: Date.now() - 1000,
        playCount: 0,
        lastPlayedAt: null,
        isFavorite: true,
        accentColor: '#ff3b8d',
        coverDataUrl: art1.full,
        coverThumb: art1.thumb,
        hasCover: true,
        lyrics: [
          '[00:00.50] Chào mừng bạn đến với Aura Music',
          '[00:04.20] Nhấn nút Thêm Nhạc để chọn file MP3, M4A, FLAC từ iPhone',
          '[00:08.50] Toàn bộ nhạc được lưu trực tiếp trên máy để nghe offline',
          '[00:13.00] Vuốt hoặc chạm nút EQ để chỉnh 5 băng tần âm thanh',
          '[00:17.50] Hỗ trợ hẹn giờ tắt nhạc & điều khiển ngoài màn hình khóa',
          '[00:22.00] Thêm ra màn hình chính iPhone để dùng như ứng dụng gốc ♪'
        ].join('\n')
      },
      buffer: track1Buffer
    },
    {
      meta: {
        id: 'demo-ocean-breeze',
        title: 'Sóng Biển Chiều (Demo)',
        artist: 'Aura Synth Studio',
        album: 'Midnight Sessions',
        year: '2026',
        duration: 26,
        mimeType: 'audio/wav',
        fileName: 'Song-Bien-Chieu-Demo.wav',
        fileSize: track2Buffer.byteLength,
        dateAdded: Date.now(),
        playCount: 0,
        lastPlayedAt: null,
        isFavorite: false,
        accentColor: '#38bdf8',
        coverDataUrl: art2.full,
        coverThumb: art2.thumb,
        hasCover: true,
        lyrics: [
          '[00:00.50] Giai điệu thư giãn thử nghiệm sóng nhạc trực tiếp',
          '[00:05.00] Bạn có thể tạo Playlist, đánh dấu Yêu thích hoặc lặp đoạn A-B',
          '[00:10.50] Chạm vào bất kỳ dòng lời nào để tua nhanh đến đoạn đó',
          '[00:16.00] Đổi tốc độ phát từ 0.5x đến 2.0x linh hoạt',
          '[00:21.00] Thưởng thức âm nhạc không giới hạn cùng Aura Music ♪'
        ].join('\n')
      },
      buffer: track2Buffer
    }
  ];
}
