// Pure-JS offline audio tag parser (ID3v2 for MP3, MP4/M4A atoms for Apple audio, FLAC metadata)
// Plus LRC synced lyrics parser, cover art compressor, and accent color extractor.

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const latin1Decoder = new TextDecoder('iso-8859-1', { fatal: false });
const utf16LeDecoder = new TextDecoder('utf-16le', { fatal: false });
const utf16BeDecoder = new TextDecoder('utf-16be', { fatal: false });

function stripNulls(str) {
  return (str || '').replace(/\0+/g, '').trim();
}

function decodeId3Text(bytes, encodingByte) {
  if (!bytes || bytes.length === 0) return '';
  try {
    if (encodingByte === 0) {
      return stripNulls(latin1Decoder.decode(bytes));
    }
    if (encodingByte === 1) {
      // UTF-16 with BOM
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return stripNulls(utf16LeDecoder.decode(bytes.subarray(2)));
      }
      if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return stripNulls(utf16BeDecoder.decode(bytes.subarray(2)));
      }
      return stripNulls(utf16LeDecoder.decode(bytes));
    }
    if (encodingByte === 2) {
      return stripNulls(utf16BeDecoder.decode(bytes));
    }
    return stripNulls(utf8Decoder.decode(bytes));
  } catch {
    return stripNulls(utf8Decoder.decode(bytes));
  }
}

function readSynchsafe32(view, offset) {
  return (
    ((view.getUint8(offset) & 0x7f) << 21) |
    ((view.getUint8(offset + 1) & 0x7f) << 14) |
    ((view.getUint8(offset + 2) & 0x7f) << 7) |
    (view.getUint8(offset + 3) & 0x7f)
  );
}

function findNullTerminator(bytes, start, isWide) {
  if (isWide) {
    for (let i = start; i + 1 < bytes.length; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
    }
    return bytes.length;
  }
  for (let i = start; i < bytes.length; i++) {
    if (bytes[i] === 0) return i;
  }
  return bytes.length;
}

function parseID3v2(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 10) return null;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null; // 'ID3'

  const view = new DataView(buffer);
  const major = bytes[3];
  const flags = bytes[5];
  const tagSize = readSynchsafe32(view, 6);
  const tagEnd = Math.min(bytes.length, 10 + tagSize);

  let offset = 10;
  // Extended header
  if (flags & 0x40) {
    if (offset + 4 <= tagEnd) {
      const extSize = major === 4 ? readSynchsafe32(view, offset) : view.getUint32(offset, false);
      offset += major === 4 ? extSize : extSize + 4;
    }
  }

  const result = {};

  while (offset < tagEnd) {
    if (bytes[offset] === 0) break;

    let frameId = '';
    let frameSize = 0;
    let headerLen = 10;

    if (major === 2) {
      if (offset + 6 > tagEnd) break;
      frameId = latin1Decoder.decode(bytes.subarray(offset, offset + 3));
      frameSize = (bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5];
      headerLen = 6;
    } else {
      if (offset + 10 > tagEnd) break;
      frameId = latin1Decoder.decode(bytes.subarray(offset, offset + 4));
      frameSize = major === 4 ? readSynchsafe32(view, offset + 4) : view.getUint32(offset + 4, false);
      headerLen = 10;
    }

    if (frameSize <= 0 || offset + headerLen + frameSize > tagEnd) break;
    const frameBytes = bytes.subarray(offset + headerLen, offset + headerLen + frameSize);
    offset += headerLen + frameSize;

    if ((frameId === 'TIT2' || frameId === 'TT2') && frameBytes.length > 1) {
      result.title = decodeId3Text(frameBytes.subarray(1), frameBytes[0]);
    } else if ((frameId === 'TPE1' || frameId === 'TP1') && frameBytes.length > 1) {
      result.artist = decodeId3Text(frameBytes.subarray(1), frameBytes[0]);
    } else if ((frameId === 'TALB' || frameId === 'TAL') && frameBytes.length > 1) {
      result.album = decodeId3Text(frameBytes.subarray(1), frameBytes[0]);
    } else if ((frameId === 'TYER' || frameId === 'TDRC' || frameId === 'TYE') && frameBytes.length > 1) {
      const y = decodeId3Text(frameBytes.subarray(1), frameBytes[0]);
      if (y) result.year = y.slice(0, 4);
    } else if ((frameId === 'USLT' || frameId === 'ULT') && frameBytes.length > 5) {
      const enc = frameBytes[0];
      const isWide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(frameBytes, 4, isWide);
      const textStart = descEnd + (isWide ? 2 : 1);
      if (textStart < frameBytes.length) {
        const lyr = decodeId3Text(frameBytes.subarray(textStart), enc);
        if (lyr) result.lyrics = lyr;
      }
    } else if ((frameId === 'APIC' || frameId === 'PIC') && !result.coverBlob && frameBytes.length > 10) {
      const enc = frameBytes[0];
      const isWide = enc === 1 || enc === 2;
      let pos = 1;
      let mime = 'image/jpeg';

      if (frameId === 'PIC') {
        const fmt = latin1Decoder.decode(frameBytes.subarray(pos, pos + 3)).toUpperCase();
        mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
        pos += 3;
      } else {
        const mimeEnd = findNullTerminator(frameBytes, pos, false);
        const parsedMime = latin1Decoder.decode(frameBytes.subarray(pos, mimeEnd)).trim();
        if (parsedMime && parsedMime.includes('/')) mime = parsedMime;
        else if (parsedMime.toLowerCase() === 'png') mime = 'image/png';
        pos = mimeEnd + 1;
      }
      pos += 1; // picture type byte
      const descEnd = findNullTerminator(frameBytes, pos, isWide);
      const imgStart = descEnd + (isWide ? 2 : 1);
      if (imgStart < frameBytes.length) {
        const imgBytes = frameBytes.subarray(imgStart);
        if (imgBytes.length > 32) {
          result.coverBlob = new Blob([imgBytes], { type: mime });
        }
      }
    }
  }

  return result;
}

function parseMP4(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12) return null;
  const ftyp = latin1Decoder.decode(bytes.subarray(4, 8));
  if (ftyp !== 'ftyp') return null;

  const result = {};
  const CONTAINER_BOXES = new Set(['moov', 'udta', 'meta', 'ilst']);

  function readBoxType(offset) {
    return latin1Decoder.decode(bytes.subarray(offset, offset + 4));
  }

  function walk(start, end) {
    let offset = start;
    while (offset + 8 <= end) {
      let size = view.getUint32(offset, false);
      const type = readBoxType(offset + 4);
      let headerSize = 8;

      if (size === 1) {
        if (offset + 16 > end) break;
        const high = view.getUint32(offset + 8, false);
        const low = view.getUint32(offset + 12, false);
        size = high * 4294967296 + low;
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }

      if (!Number.isSafeInteger(size) || size < headerSize || offset + size > end) break;

      const contentStart = offset + headerSize;
      const contentEnd = offset + size;

      if (type === 'meta') {
        // 'meta' is a FullBox: 4 bytes version+flags before children
        if (contentStart + 4 < contentEnd) {
          walk(contentStart + 4, contentEnd);
        }
      } else if (CONTAINER_BOXES.has(type)) {
        walk(contentStart, contentEnd);
      } else if (type === '\xa9nam' || type === '\xa9ART' || type === 'aART' || type === '\xa9alb' || type === '\xa9day' || type === '\xa9lyr' || type === 'covr') {
        // Find nested 'data' atom
        let sub = contentStart;
        while (sub + 16 <= contentEnd) {
          const subSize = view.getUint32(sub, false);
          const subType = readBoxType(sub + 4);
          if (subSize < 16 || sub + subSize > contentEnd) break;
          if (subType === 'data') {
            const dataType = view.getUint32(sub + 8, false);
            const payload = bytes.subarray(sub + 16, sub + subSize);
            if (type === 'covr') {
              const mime = dataType === 14 ? 'image/png' : 'image/jpeg';
              if (payload.length > 32) {
                result.coverBlob = new Blob([payload], { type: mime });
              }
            } else {
              const text = stripNulls(utf8Decoder.decode(payload));
              if (type === '\xa9nam') result.title = text;
              else if (type === '\xa9ART') result.artist = text;
              else if (type === 'aART' && !result.artist) result.artist = text;
              else if (type === '\xa9alb') result.album = text;
              else if (type === '\xa9day') result.year = text.slice(0, 4);
              else if (type === '\xa9lyr') result.lyrics = text;
            }
            break;
          }
          sub += subSize;
        }
      }

      offset = contentEnd;
    }
  }

  walk(0, bytes.length);
  return result;
}

// Parse MP4 'moov' metadata from a tail slice without loading huge 'mdat' audio into RAM
function parseMP4Tail(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 16) return null;
  const view = new DataView(buffer);
  // Find top-level 'moov' atom: [size:4]['m','o','o','v']
  for (let i = 4; i <= bytes.length - 8; i++) {
    if (bytes[i] === 0x6d && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x6f && bytes[i + 3] === 0x76) {
      const boxSize = view.getUint32(i - 4, false);
      if (boxSize >= 16 && (i - 4) + boxSize <= bytes.length) {
        // Synthesize minimal 'ftyp' prefix + sliced 'moov' so parseMP4 handles it uniformly
        const moovSlice = bytes.subarray(i - 4, i - 4 + boxSize);
        const synthetic = new Uint8Array(12 + moovSlice.length);
        synthetic[3] = 12;
        synthetic[4] = 0x66; synthetic[5] = 0x74; synthetic[6] = 0x79; synthetic[7] = 0x70; // 'ftyp'
        synthetic.set(moovSlice, 12);
        return parseMP4(synthetic.buffer);
      }
    }
  }
  return null;
}

function parseFLAC(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 8) return null;
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) return null; // 'fLaC'

  const view = new DataView(buffer);
  const result = {};
  let offset = 4;

  while (offset + 4 <= bytes.length) {
    const header = bytes[offset];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 4;
    if (offset + blockLen > bytes.length) break;

    if (blockType === 4) {
      // VORBIS_COMMENT
      let pos = offset;
      if (pos + 4 <= offset + blockLen) {
        const vendorLen = view.getUint32(pos, true);
        pos += 4 + vendorLen;
        if (pos + 4 <= offset + blockLen) {
          const count = view.getUint32(pos, true);
          pos += 4;
          for (let i = 0; i < count && pos + 4 <= offset + blockLen; i++) {
            const len = view.getUint32(pos, true);
            pos += 4;
            if (pos + len > offset + blockLen) break;
            const entry = utf8Decoder.decode(bytes.subarray(pos, pos + len));
            pos += len;
            const eq = entry.indexOf('=');
            if (eq > 0) {
              const key = entry.slice(0, eq).toUpperCase();
              const val = entry.slice(eq + 1).trim();
              if (key === 'TITLE') result.title = val;
              else if (key === 'ARTIST') result.artist = val;
              else if (key === 'ALBUM') result.album = val;
              else if (key === 'DATE') result.year = val.slice(0, 4);
              else if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') result.lyrics = val;
            }
          }
        }
      }
    } else if (blockType === 6 && !result.coverBlob) {
      // PICTURE
      let pos = offset + 4; // skip picture type
      if (pos + 4 <= offset + blockLen) {
        const mimeLen = view.getUint32(pos, false);
        pos += 4;
        const mime = latin1Decoder.decode(bytes.subarray(pos, pos + mimeLen)) || 'image/jpeg';
        pos += mimeLen;
        const descLen = view.getUint32(pos, false);
        pos += 4 + descLen + 16; // width, height, depth, indexed colors
        if (pos + 4 <= offset + blockLen) {
          const dataLen = view.getUint32(pos, false);
          pos += 4;
          if (pos + dataLen <= offset + blockLen && dataLen > 32) {
            result.coverBlob = new Blob([bytes.subarray(pos, pos + dataLen)], { type: mime });
          }
        }
      }
    }

    offset += blockLen;
    if (isLast) break;
  }

  return result;
}

export function hashString(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

export function getFallbackPalette(seedText) {
  const palettes = [
    { accent: '#ff3b7f', bg1: '#3c1438', bg2: '#181430' },
    { accent: '#38bdf8', bg1: '#0f2b46', bg2: '#13162d' },
    { accent: '#a855f7', bg1: '#2e164a', bg2: '#141328' },
    { accent: '#f97316', bg1: '#421f13', bg2: '#1b1420' },
    { accent: '#10b981', bg1: '#0f352e', bg2: '#111827' },
    { accent: '#ec4899', bg1: '#421633', bg2: '#19142c' },
    { accent: '#6366f1', bg1: '#1d2052', bg2: '#121329' },
    { accent: '#eab308', bg1: '#3c2e10', bg2: '#1a171c' }
  ];
  return palettes[hashString(seedText || 'aura') % palettes.length];
}

export function parseFileNameMeta(fileName) {
  const base = fileName
    .replace(/\.[^/.]+$/, '')
    .replace(/_/g, ' ')
    .replace(/^\d{1,3}[\s._-]+/, '')
    .trim();

  const dashMatch = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    return {
      artist: dashMatch[1].trim(),
      title: dashMatch[2].trim()
    };
  }
  return {
    artist: 'Nghệ sĩ chưa rõ',
    title: base || 'Bài hát chưa đặt tên'
  };
}

let _webpEncodeSupported = null;
function getCoverMime() {
  if (_webpEncodeSupported === null) {
    try {
      const probe = document.createElement('canvas');
      probe.width = 1;
      probe.height = 1;
      _webpEncodeSupported = probe.toDataURL('image/webp', 0.8).startsWith('data:image/webp');
      probe.width = 0;
      probe.height = 0;
    } catch {
      _webpEncodeSupported = false;
    }
  }
  return _webpEncodeSupported ? 'image/webp' : 'image/jpeg';
}

export async function processCoverImage(blob) {
  if (!blob) return { coverDataUrl: null, coverThumb: null, accentColor: null };
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = url;
    });

    const maxDim = 512;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);

    // Extract vibrant accent color from a small sample
    let accentColor = null;
    try {
      const sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 24;
      sampleCanvas.height = 24;
      const sctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      sctx.drawImage(img, 0, 0, 24, 24);
      const data = sctx.getImageData(0, 0, 24, 24).data;
      sampleCanvas.width = 0;
      sampleCanvas.height = 0;

      let bestScore = -1;
      let bestRgb = [255, 59, 127];
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const lum = (max + min) / 510;
        const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
        // Favor vivid mid-to-bright colors so accents pop on dark OLED UI
        const lumScore = 1 - Math.abs(lum - 0.56) * 1.8;
        const score = sat * 1.4 + lumScore;
        if (score > bestScore && lum > 0.22 && lum < 0.85) {
          bestScore = score;
          bestRgb = [r, g, b];
        }
      }
      accentColor = `rgb(${bestRgb[0]}, ${bestRgb[1]}, ${bestRgb[2]})`;
    } catch {
      accentColor = null;
    }

    // Use JPEG for 512px coverDataUrl (100% compatible with iOS Lock Screen MPNowPlayingInfoCenter)
    // while keeping 144px list thumbnails in lighter WebP
    const coverDataUrl = canvas.toDataURL('image/jpeg', 0.82);
    canvas.width = 0;
    canvas.height = 0;
    const coverThumb = renderThumb(img);
    return { coverDataUrl, coverThumb, accentColor };
  } catch {
    return { coverDataUrl: null, coverThumb: null, accentColor: null };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Small (144px) WebP/JPEG thumbnail for list rows / mini player: ~3-6 KB instead of ~60 KB
const THUMB_SIZE = 144;

function renderThumb(img) {
  const canvas = document.createElement('canvas');
  canvas.width = THUMB_SIZE;
  canvas.height = THUMB_SIZE;
  const ctx = canvas.getContext('2d');
  const sw = img.naturalWidth || img.width || THUMB_SIZE;
  const sh = img.naturalHeight || img.height || THUMB_SIZE;
  const side = Math.min(sw, sh);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, THUMB_SIZE, THUMB_SIZE);
  const out = canvas.toDataURL(getCoverMime(), 0.76);
  canvas.width = 0;
  canvas.height = 0;
  return out;
}

export async function makeThumbFromDataUrl(dataUrl) {
  if (!dataUrl) return null;
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    return renderThumb(img);
  } catch {
    return null;
  }
}

// Reuse a single detached <audio> probe across batch imports so iOS WebKit
// does not allocate & leak 30+ hardware AVPlayer decoders during folder imports.
let _probeAudio = null;
let _probeBusy = false;

export function extractAudioDuration(blob) {
  return new Promise((resolve) => {
    const shared = !_probeBusy;
    if (shared) {
      if (!_probeAudio) {
        _probeAudio = document.createElement('audio');
        _probeAudio.preload = 'metadata';
      }
      _probeBusy = true;
    }
    const audio = shared ? _probeAudio : document.createElement('audio');
    const url = URL.createObjectURL(blob);
    let settled = false;

    const done = (dur) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {}
      URL.revokeObjectURL(url);
      if (shared) _probeBusy = false;
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 0);
    };

    const timer = setTimeout(() => done(0), 3500);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(0);
    audio.src = url;
  });
}

function safeParseBufferTags(buf) {
  if (!buf || !buf.byteLength) return {};
  try {
    const id3 = parseID3v2(buf);
    if (id3) return id3;
  } catch {}
  try {
    const mp4 = parseMP4(buf);
    if (mp4) return mp4;
  } catch {}
  try {
    const flac = parseFLAC(buf);
    if (flac) return flac;
  } catch {}
  return {};
}

// Read only the metadata portion of large audio files (avoids pulling 50MB FLAC/WAV into RAM)
async function readTagsFromFileSlice(file) {
  try {
    const size = file.size || 0;
    if (size <= 4 * 1024 * 1024) {
      const full = await file.arrayBuffer();
      return safeParseBufferTags(full);
    }

    const head = await file.slice(0, Math.min(size, 16)).arrayBuffer();
    const b = new Uint8Array(head);

    // ID3v2 (MP3): read exact header + tagSize only
    if (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
      const tagSize = readSynchsafe32(new DataView(head), 6);
      const sliceLen = Math.min(size, Math.min(16 * 1024 * 1024, 10 + tagSize + 16));
      const buf = await file.slice(0, sliceLen).arrayBuffer();
      return safeParseBufferTags(buf);
    }

    // FLAC: metadata blocks (VORBIS_COMMENT + PICTURE) sit at the beginning
    if (b.length >= 4 && b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) {
      const buf = await file.slice(0, Math.min(size, 2 * 1024 * 1024)).arrayBuffer();
      return safeParseBufferTags(buf);
    }

    // MP4/M4A: check head 2MB, and if moov sits at end of file check tail 2MB
    if (b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
      const headBuf = await file.slice(0, Math.min(size, 2 * 1024 * 1024)).arrayBuffer();
      const headTags = safeParseBufferTags(headBuf);
      if (headTags.title || headTags.artist || headTags.coverBlob) return headTags;
      const tailStart = Math.max(0, size - 2 * 1024 * 1024);
      const tailBuf = await file.slice(tailStart, size).arrayBuffer();
      try {
        return parseMP4Tail(tailBuf) || headTags;
      } catch {
        return headTags;
      }
    }

    // WAV / OGG / other containers: small header probe only
    const probe = await file.slice(0, Math.min(size, 256 * 1024)).arrayBuffer();
    return safeParseBufferTags(probe);
  } catch {
    return {};
  }
}

export async function extractTrackMetadata(file, arrayBuffer = null) {
  const tags = arrayBuffer
    ? safeParseBufferTags(arrayBuffer)
    : await readTagsFromFileSlice(file);
  const fallback = parseFileNameMeta(file.name);

  const title = tags.title || fallback.title;
  const artist = tags.artist || fallback.artist;
  const album = tags.album || 'Thư viện cá nhân';
  const year = tags.year || '';
  const lyrics = tags.lyrics || '';

  const [coverResult, duration] = await Promise.all([
    processCoverImage(tags.coverBlob).catch(() => ({ coverDataUrl: null, coverThumb: null, accentColor: null })),
    extractAudioDuration(file).catch(() => 0)
  ]);
  const { coverDataUrl, coverThumb, accentColor } = coverResult;

  const palette = getFallbackPalette(`${title}-${artist}`);

  return {
    title,
    artist,
    album,
    year,
    lyrics,
    duration,
    coverDataUrl,
    coverThumb,
    accentColor: accentColor || palette.accent
  };
}

export function parseLyrics(rawLyrics) {
  if (!rawLyrics || !rawLyrics.trim()) {
    return { synced: false, lines: [] };
  }

  const timeTagRegex = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const syncedLines = [];
  const rawLines = rawLyrics.replace(/\r\n/g, '\n').split('\n');

  for (const line of rawLines) {
    const matches = [...line.matchAll(timeTagRegex)];
    if (matches.length > 0) {
      const text = line.replace(timeTagRegex, '').trim();
      for (const m of matches) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const fracStr = m[3] || '0';
        const frac = parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10) / 1000;
        syncedLines.push({
          time: min * 60 + sec + frac,
          text: text || '♪'
        });
      }
    }
  }

  if (syncedLines.length >= 2) {
    syncedLines.sort((a, b) => a.time - b.time);
    return { synced: true, lines: syncedLines };
  }

  // Plain unsynced lyrics
  const plainLines = rawLines
    .map((line) => line.replace(/^\[[a-zA-Z]+:[^\]]*\]$/, '').trim())
    .filter((line) => line.length > 0)
    .map((text) => ({ time: null, text }));

  return { synced: false, lines: plainLines };
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}
