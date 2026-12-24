import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');

const BLOCK_TAGS = new Set([
  'html', 'head', 'meta', 'link', 'title', 'body', 'header', 'main', 'nav',
  'section', 'div', 'ul', 'ol', 'li', 'form', 'dialog', 'hr', 'progress',
  'select', 'optgroup', 'option', 'svg', 'path', 'circle', 'rect', 'polygon',
  'line', 'polyline', 'script', 'input', 'h1', 'h2', 'h3', 'p', 'label',
  'button', 'a', 'audio'
]);

function minifyHtml(source) {
  let out = source
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, '')
    // Collapse newlines & indentation into single spaces (preserves inline spacing between text/strong/span)
    .replace(/\s+/g, ' ');

  // Remove spaces strictly between adjacent tags when at least one side is a structural/block tag
  // (keeps spaces between adjacent inline tags like </strong> <em> or </span> <span>)
  out = out.replace(/(<\/?([a-zA-Z0-9-]+)[^>]*>)\s+(<\/?([a-zA-Z0-9-]+)[^>]*>)/g, (match, t1, n1, t2, n2) => {
    const a = n1.toLowerCase();
    const b = n2.toLowerCase();
    if (BLOCK_TAGS.has(a) || BLOCK_TAGS.has(b)) {
      // Preserve space between two adjacent inline buttons/links if needed? Both are flex/grid children in this app.
      return `${t1}${t2}`;
    }
    return match;
  });

  // Run a second pass for chained > < boundaries (e.g. </div> </div> </div>)
  out = out.replace(/(<\/?([a-zA-Z0-9-]+)[^>]*>)\s+(<\/?([a-zA-Z0-9-]+)[^>]*>)/g, (match, t1, n1, t2, n2) => {
    if (BLOCK_TAGS.has(n1.toLowerCase()) || BLOCK_TAGS.has(n2.toLowerCase())) {
      return `${t1}${t2}`;
    }
    return match;
  });

  return out.trim();
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function main() {
  await fs.mkdir(distDir, { recursive: true });

  // 1. Bundle + minify JS (4 ES modules -> 1 single minified file)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'js', 'app.js')],
    outfile: path.join(distDir, 'app.min.js'),
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['safari15', 'chrome100'],
    legalComments: 'none'
  });

  // 2. Minify CSS (preserving modern syntax & legacy fallback declarations)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'css', 'styles.css')],
    outfile: path.join(distDir, 'styles.min.css'),
    bundle: false,
    minify: true,
    legalComments: 'none'
  });

  // 3. Minify Service Worker (sw.src.js -> sw.js at root scope)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'sw.src.js')],
    outfile: path.join(rootDir, 'sw.js'),
    bundle: false,
    minify: true,
    target: ['safari15', 'chrome100'],
    legalComments: 'none'
  });

  // 4. Minify HTML (index.src.html -> index.html)
  const rawHtml = await fs.readFile(path.join(rootDir, 'index.src.html'), 'utf8');
  const minHtml = minifyHtml(rawHtml);
  await fs.writeFile(path.join(rootDir, 'index.html'), minHtml, 'utf8');

  // Report size savings
  const jsSrcSizes = await Promise.all(
    ['app.js', 'db.js', 'metadata.js', 'audio-engine.js'].map(async (f) => (await fs.stat(path.join(rootDir, 'js', f))).size)
  );
  const rawJsBytes = jsSrcSizes.reduce((a, b) => a + b, 0);
  const minJsBuf = await fs.readFile(path.join(distDir, 'app.min.js'));
  const rawCssBytes = (await fs.stat(path.join(rootDir, 'css', 'styles.css'))).size;
  const minCssBuf = await fs.readFile(path.join(distDir, 'styles.min.css'));
  const rawSwBytes = (await fs.stat(path.join(rootDir, 'sw.src.js'))).size;
  const minSwBuf = await fs.readFile(path.join(rootDir, 'sw.js'));
  const rawHtmlBytes = Buffer.byteLength(rawHtml, 'utf8');
  const minHtmlBuf = Buffer.from(minHtml, 'utf8');

  const rows = [
    ['JS (4 -> 1)', rawJsBytes, minJsBuf],
    ['CSS', rawCssBytes, minCssBuf],
    ['SW', rawSwBytes, minSwBuf],
    ['HTML', rawHtmlBytes, minHtmlBuf]
  ];

  console.log('\nAura Music production build complete:\n');
  let totRaw = 0;
  let totMin = 0;
  let totGz = 0;
  for (const [label, raw, buf] of rows) {
    const gz = zlib.gzipSync(buf).byteLength;
    const pct = Math.round((1 - buf.byteLength / raw) * 100);
    totRaw += raw;
    totMin += buf.byteLength;
    totGz += gz;
    console.log(`  ${label.padEnd(12)} ${fmtKB(raw).padStart(9)} -> ${fmtKB(buf.byteLength).padStart(9)} (-${pct}%)  | gzip: ${fmtKB(gz)}`);
  }
  const totPct = Math.round((1 - totMin / totRaw) * 100);
  console.log(`  ${'TOTAL'.padEnd(12)} ${fmtKB(totRaw).padStart(9)} -> ${fmtKB(totMin).padStart(9)} (-${totPct}%)  | gzip: ${fmtKB(totGz)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
