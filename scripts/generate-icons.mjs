import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, '../icons');

// CRC32 table for PNG chunk encoding
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, min = 0, max = 1) {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay));
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  return Math.hypot(dx, dy);
}

function sdEllipse(px, py, cx, cy, rx, ry, angleRad) {
  const dx = px - cx;
  const dy = py - cy;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const lx = (dx * c + dy * s) / rx;
  const ly = (-dx * s + dy * c) / ry;
  return (Math.hypot(lx, ly) - 1) * Math.min(rx, ry);
}

function sampleIcon(u, v, scale = 1.0) {
  // Rich deep obsidian + aurora magenta/violet/cyan background (full bleed for iOS!)
  let r = 13 + u * 24 + v * 12;
  let g = 14 + (1 - u) * 16 + v * 18;
  let b = 34 + (1 - v) * 32 + u * 24;

  // Radial aurora glows
  const dGlow1 = Math.hypot(u - 0.22, v - 0.18);
  const glow1 = Math.exp(-dGlow1 * dGlow1 * 4.5);
  r += glow1 * 215;
  g += glow1 * 45;
  b += glow1 * 135;

  const dGlow2 = Math.hypot(u - 0.82, v - 0.80);
  const glow2 = Math.exp(-dGlow2 * dGlow2 * 3.8);
  r += glow2 * 38;
  g += glow2 * 160;
  b += glow2 * 235;

  const dGlow3 = Math.hypot(u - 0.5, v - 0.5);
  const glow3 = Math.exp(-dGlow3 * dGlow3 * 7.5);
  r += glow3 * 75;
  g += glow3 * 35;
  b += glow3 * 120;

  // Transform coordinates around center for foreground emblem
  const x = (u - 0.5) / scale;
  const y = (v - 0.5) / scale;

  // Soft outer luminous soundwave ring
  const rad = Math.hypot(x, y);
  const ring1 = Math.abs(rad - 0.345) - 0.011;
  const ring1Alpha = (1 - smoothstep(-0.005, 0.005, ring1)) * 0.24;

  // Inner frosted glass disc
  const discDist = rad - 0.285;
  const discAlpha = (1 - smoothstep(-0.006, 0.006, discDist)) * 0.16;

  // Subtle rim highlight on frosted disc
  const discRim = Math.abs(rad - 0.285) - 0.005;
  const rimAlpha = (1 - smoothstep(-0.004, 0.004, discRim)) * 0.32;

  // Composite soft glass layers
  const bgBlend = clamp(ring1Alpha + discAlpha + rimAlpha);
  r = r * (1 - bgBlend) + 255 * bgBlend;
  g = g * (1 - bgBlend) + 255 * bgBlend;
  b = b * (1 - bgBlend) + 255 * bgBlend;

  // Crisp beamed eighth-note music icon (modern Apple-Music-inspired geometry)
  // Left note head
  const head1 = sdEllipse(x, y, -0.095, 0.135, 0.072, 0.054, -0.28);
  // Right note head
  const head2 = sdEllipse(x, y, 0.115, 0.098, 0.072, 0.054, -0.28);
  // Left stem
  const stem1 = sdSegment(x, y, -0.036, 0.125, -0.036, -0.140) - 0.024;
  // Right stem
  const stem2 = sdSegment(x, y, 0.174, 0.088, 0.174, -0.180) - 0.024;
  // Top angled beam (thick rounded bar)
  const beam = sdSegment(x, y, -0.036, -0.140, 0.174, -0.180) - 0.038;
  // Second subtle parallel highlight bar inside beam
  const beam2 = sdSegment(x, y, -0.036, -0.072, 0.174, -0.112) - 0.017;

  const noteDist = Math.min(head1, head2, stem1, stem2, beam, beam2);

  // Soft drop shadow behind note
  const shHead1 = sdEllipse(x - 0.01, y - 0.02, -0.095, 0.135, 0.075, 0.057, -0.28);
  const shHead2 = sdEllipse(x - 0.01, y - 0.02, 0.115, 0.098, 0.075, 0.057, -0.28);
  const shStem1 = sdSegment(x - 0.01, y - 0.02, -0.036, 0.125, -0.036, -0.140) - 0.028;
  const shStem2 = sdSegment(x - 0.01, y - 0.02, 0.174, 0.088, 0.174, -0.180) - 0.028;
  const shBeam = sdSegment(x - 0.01, y - 0.02, -0.036, -0.140, 0.174, -0.180) - 0.042;
  const shadowDist = Math.min(shHead1, shHead2, shStem1, shStem2, shBeam);
  const shadowAlpha = (1 - smoothstep(-0.025, 0.045, shadowDist)) * 0.34;
  r *= (1 - shadowAlpha);
  g *= (1 - shadowAlpha);
  b *= (1 - shadowAlpha);

  // Crisp note fill (pure warm white with subtle lavender tint at bottom)
  const noteAlpha = 1 - smoothstep(-0.0045, 0.0045, noteDist);
  const nr = 255;
  const ng = 248 - y * 24;
  const nb = 255;

  r = r * (1 - noteAlpha) + nr * noteAlpha;
  g = g * (1 - noteAlpha) + ng * noteAlpha;
  b = b * (1 - noteAlpha) + nb * noteAlpha;

  return [
    Math.round(clamp(r, 0, 255)),
    Math.round(clamp(g, 0, 255)),
    Math.round(clamp(b, 0, 255)),
    255
  ];
}

function renderIcon(size, scale = 1.0) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 2; // 2x2 SSAA for ultra-smooth edges
  const invSamples = 1 / (samples * samples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          const [sr, sg, sb, sa] = sampleIcon(u, v, scale);
          r += sr; g += sg; b += sb; a += sa;
        }
      }
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(r * invSamples);
      rgba[idx + 1] = Math.round(g * invSamples);
      rgba[idx + 2] = Math.round(b * invSamples);
      rgba[idx + 3] = Math.round(a * invSamples);
    }
  }
  return encodePNG(size, size, rgba);
}

const SVG_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#191336"/>
      <stop offset="50%" stop-color="#111229"/>
      <stop offset="100%" stop-color="#0b1a2e"/>
    </linearGradient>
    <radialGradient id="g1" cx="22%" cy="18%" r="55%">
      <stop offset="0%" stop-color="#e8368f" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#e8368f" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g2" cx="82%" cy="80%" r="58%">
      <stop offset="0%" stop-color="#28a8f0" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#28a8f0" stop-opacity="0"/>
    </radialGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#040510" flood-opacity="0.42"/>
    </filter>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#g1)"/>
  <rect width="512" height="512" fill="url(#g2)"/>
  <circle cx="256" cy="256" r="176" fill="none" stroke="#ffffff" stroke-opacity="0.24" stroke-width="10"/>
  <circle cx="256" cy="256" r="146" fill="#ffffff" fill-opacity="0.14" stroke="#ffffff" stroke-opacity="0.32" stroke-width="4"/>
  <g filter="url(#shadow)" fill="#ffffff">
    <path d="M225 182 L357 156 C366 154 374 161 374 170 L374 300 C374 322 352 340 326 340 C300 340 282 325 282 306 C282 287 302 272 328 272 C336 272 343 273 349 276 L349 214 L250 234 L250 322 C250 344 228 362 202 362 C176 362 158 347 158 328 C158 309 178 294 204 294 C212 294 219 295 225 298 L225 182 Z"/>
  </g>
</svg>
`;

async function main() {
  await fs.mkdir(iconsDir, { recursive: true });
  await fs.writeFile(path.join(iconsDir, 'icon.svg'), SVG_ICON, 'utf8');
  await fs.writeFile(path.join(iconsDir, 'apple-touch-icon.png'), renderIcon(180, 1.0));
  await fs.writeFile(path.join(iconsDir, 'icon-192.png'), renderIcon(192, 1.0));
  await fs.writeFile(path.join(iconsDir, 'icon-512.png'), renderIcon(512, 1.0));
  await fs.writeFile(path.join(iconsDir, 'icon-maskable-512.png'), renderIcon(512, 0.8));
  console.log('Generated all PWA icons in', iconsDir);
}

main();
