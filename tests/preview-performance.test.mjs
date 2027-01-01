import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PNG } from 'pngjs';
import { Resvg } from '@resvg/resvg-js';
import { createStickerPixSheets, graphicGroup, renderStickerPix } from '../dist/index.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const pixelHash = bytes => { const png = PNG.sync.read(bytes); assert.equal(png.width, 1134); assert.equal(png.height, 2008); return hash(png.data); };
function fixture(nativeWidth, nativeHeight, png, cutPath, count = 1, inches = .8) {
  const decoded = PNG.sync.read(png);
  const image = { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'source', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encrypted'), LayerNativeSize: { Width: nativeWidth, Height: nativeHeight },
      LayerImageDetails: [{ ImageSourceId: -123, ImageSourceUuid: 'synthetic' }],
      LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { ImageSourceUuid: 'synthetic',
        PrintMetaData: { FileName: 'synthetic.png', FillSize: { Width: decoded.width, Height: decoded.height } } } } } }]) };
  const canvas = createStickerPixSheets('performance', Array.from({ length: count }, (_, i) => ({ name: `sticker-${i}`, image, width: inches, height: inches })), 'synthetic')[0];
  const groups = canvas.CanvasRootGraphic.GraphicContainer.Children;
  assert.equal(groups.length, count);
  groups.forEach((g, i) => { g.GraphicId = `sticker-${i}`; g.GraphicContainer.StickerizedGraphic.Border.Color = i % 2 ? '#8AC937' : '#FFE8D0'; });
  return { canvas, artwork: groups.map(g => ({ graphicId: g.GraphicId, png, cutPath, cachedPrintPath: cutPath })) };
}
function renderedPng(width, height, path) {
  return new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path d="${path}" fill="#217baf" opacity=".65" fill-rule="evenodd"/></svg>`, { font: { loadSystemFonts: false } }).render().asPng();
}

// Reproduce CPU/RSS/heap measurements with:
// node --expose-gc --test tests/preview-performance.test.mjs
// Timings are diagnostics, not machine-dependent pass/fail thresholds.
// Pixel golden hashes come from the pre-Rust renderer at 0dc6718. PNG compression may differ.
test('repeated native-resolution sheets preserve proof pixels, footprints and reports', t => {
  const path = 'M 120 120 L 1080 120 L 1080 1080 L 120 1080 Z M 400 400 L 800 400 L 800 800 L 400 800 Z';
  const f = fixture(1200, 1200, renderedPng(1200, 1200, path), path, 18);
  globalThis.gc?.();
  const start = performance.now(), cpu = process.cpuUsage(), heap = [];
  for (let i = 0; i < 3; i++) {
    const result = renderStickerPix(f.canvas, f.artwork);
    heap.push(process.memoryUsage().heapUsed);
    assert.equal(pixelHash(result.png), 'eb15e0c58d74d74b3e4ac1bddd5c2d1276863dfcafbd63e2a622a7401ddf07b4');
    assert.equal(hash(JSON.stringify(result.report)), '1c81248c34a0745461c3b4ce75c05c5837bf213f4ce8cec826f430baba6c9aa0');
    assert.equal(hash(JSON.stringify(result.footprints.map(f => ({ ...f, data: hash(f.data) })))), 'c07a735a5f31d154ecb35e28bef8ce6a082772fd99d498bda32ce1021bdb5533');
  }
  const usage = process.cpuUsage(cpu);
  t.diagnostic(JSON.stringify({ wallMs: performance.now() - start, cpuMs: (usage.user + usage.system) / 1000,
    peakRssMiB: process.resourceUsage().maxRSS / 1024, maxPostRenderHeapMiB: Math.max(...heap) / 1048576 }));
});

test('fractional native bounds retain Resvg alpha sampling and byte-offset PNG input', () => {
  const width = 201, height = 113, source = new PNG({ width, height });
  let seed = 42;
  for (let i = 0; i < source.data.length; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; source.data[i] = seed >>> 24; }
  const png = PNG.sync.write(source), padded = Buffer.concat([Buffer.from('prefix'), png, Buffer.from('suffix')]);
  const path = 'M 0 0 L 200.7 0 L 200.7 112.3 L 0 112.3 Z';
  const f = fixture(200.7, 112.3, padded.subarray(6, 6 + png.length), path);
  const result = renderStickerPix(f.canvas, f.artwork);
  assert.equal(pixelHash(result.png), '65ac4896d6399331f8f2146ec98833d618d9cabcf1b7bee4ca4d5f1947e07a42');
  assert.equal(hash(JSON.stringify(result.report)), '7910cceb5027392be7f0b69e590e0059f1db655ecad532aa8d0ff14621bd1228');
});

test('stored borders retain their magenta guide and nonwhite fill exactly', () => {
  const path = 'M 20 20 L 180 20 L 180 180 L 20 180 Z';
  const f = fixture(200, 200, renderedPng(200, 200, path), path);
  const r = 5.76, k = r * .5522847498307936, x = 51.84, y = 51.84;
  f.artwork[0].cachedBorderPath = `M ${r} 0 L ${x} 0 C ${x+k} 0 ${x+r} ${r-k} ${x+r} ${r} L ${x+r} ${y} C ${x+r} ${y+k} ${x+k} ${y+r} ${x} ${y+r} L ${r} ${y+r} C ${r-k} ${y+r} 0 ${y+k} 0 ${y} L 0 ${r} C 0 ${r-k} ${r-k} 0 ${r} 0 Z`;
  const result = renderStickerPix(f.canvas, f.artwork);
  assert.equal(result.report.ok, true);
  assert.equal(pixelHash(result.png), '1fe851f8c0ef2c626a0c4d274b46ac35839e193ef273efd628f6f708d9e5e338');
  assert.equal(hash(JSON.stringify(result.report)), '6ac2fd26941523969a71b79c6dda7c970354248c425beccf0fffb06578c68a38');
  assert.equal(hash(result.footprints[0].data), 'd0d347317dddd53ed4e5cb89c9d355af228f574bcb9ff026820a3ff2540dc8d5');
});

test('native 8-bit alpha keeps every nonzero sample, including alpha 1', () => {
  const source = new PNG({ width: 256, height: 32 });
  for (let i = 0; i < source.data.length / 4; i++) {
    source.data[i * 4] = 17; source.data[i * 4 + 1] = 53; source.data[i * 4 + 2] = 89;
    source.data[i * 4 + 3] = i % 256;
  }
  for (const colorType of [0, 2, 4, 6]) {
    const f = fixture(256, 32, PNG.sync.write(source, { colorType }), 'M 0 0 L 256 0 L 256 32 L 0 32 Z');
    const result = renderStickerPix(f.canvas, f.artwork);
    assert.equal(result.report.ok, true);
    assert.equal(result.report.checks[0].artworkPathOverlap, colorType < 4 ? 1 : 255 / 256);
  }
});

test('large resampled artwork preserves proof and physical footprint', () => {
  const path = 'M 240 240 L 2160 240 L 2160 2160 L 240 2160 Z M 800 800 L 1600 800 L 1600 1600 L 800 1600 Z';
  const f = fixture(2400, 2400, renderedPng(2400, 2400, path), path, 1, 3.2);
  const result = renderStickerPix(f.canvas, f.artwork);
  assert.equal(pixelHash(result.png), '4bcd92a7bc473a7d81a9733064d193346639b227276dcb7e4ca78730b2ad8073');
  assert.equal(hash(JSON.stringify(result.report)), 'b7528be167a2cbd84a29d6fba00e68a7dbb906689dcb4af42751d516873b0867');
  assert.equal(hash(JSON.stringify(result.footprints.map(f => ({ ...f, data: hash(f.data) })))), 'a94ac147c3b7404f643e9f8edd733cb1a8bf26f20ed2bd75232767ecfd6a8e65');
});

test('identical cached paths still fail bounds and empty-mask agreement checks', () => {
  const artworkPath = 'M 20 20 L 180 20 L 180 180 L 20 180 Z';
  const outside = 'M 300 300 L 320 300 L 320 320 L 300 320 Z';
  const f = fixture(200, 200, renderedPng(200, 200, artworkPath), outside);
  const { report } = renderStickerPix(f.canvas, f.artwork);
  assert.equal(report.ok, false);
  assert(report.errors.includes('sticker-0: cut path exceeds native artwork bounds'));
  assert(report.errors.includes('sticker-0: stored print cut path exceeds artwork bounds'));
  assert(report.errors.includes('sticker-0: stored print cut path is stale'));
});

test('16-bit alpha retains the renderer conversion before mask comparison', () => {
  const width = 256, height = 32, data = new Uint16Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 12345; data[i * 4 + 1] = 23456; data[i * 4 + 2] = 34567;
    data[i * 4 + 3] = i % 256;
  }
  const png = PNG.sync.write({ width, height, data: Buffer.from(data.buffer) }, { bitDepth: 16 });
  const pixels = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="${width}" height="${height}" href="data:image/png;base64,${png.toString('base64')}"/></svg>`, { font: { loadSystemFonts: false } }).render().pixels;
  let visible = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) visible++;
  const f = fixture(width, height, png, 'M 0 0 L 256 0 L 256 32 L 0 32 Z');
  const result = renderStickerPix(f.canvas, f.artwork);
  assert.equal(result.report.checks[0].artworkPathOverlap, visible / (width * height));
});
