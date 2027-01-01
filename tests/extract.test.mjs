import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import { extractStickerArtwork } from '../dist/extract.js';
import { extractStickerArtworkInWorker } from '../dist/preview-worker.js';
import { fixture as pngFixture } from './helpers/png.mjs';

function source(width = 120, height = 120, background = [0, 0, 0, 0]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) png.data.set(background, i);
  return png;
}
function rect(png, x, y, width, height, rgba = [220, 20, 50, 255]) {
  for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) png.data.set(rgba, (row * png.width + col) * 4);
}
const extract = png => extractStickerArtwork(PNG.sync.write(png));

test('extracts 16 stickers without coordinates and preserves every pixel and white border', () => {
  const png = source(200, 200);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    rect(png, x * 50 + 5, y * 50 + 5, 40, 40, [255, 255, 255, 255]);
    rect(png, x * 50 + 10, y * 50 + 10, 30, 30, [x * 70, y * 70, 100, 255]);
  }
  const result = extract(png);
  assert.equal(result.images.length, 16);
  assert.equal(result.contactSheets.length, 1);
  assert.equal(PNG.sync.read(result.contactSheets[0]).width, 720);
  for (const [i, image] of result.images.entries()) {
    assert.deepEqual(image.bounds, { x: i % 4 * 50 + 5, y: Math.floor(i / 4) * 50 + 5, width: 40, height: 40 });
    const decoded = PNG.sync.read(image.png);
    for (let y = 0; y < 40; y++) assert.deepEqual(decoded.data.subarray(y * 160, (y + 1) * 160),
      png.data.subarray(((image.bounds.y + y) * 200 + image.bounds.x) * 4, ((image.bounds.y + y) * 200 + image.bounds.x + 40) * 4));
  }
});

test('removes only edge-connected uniform background, keeping enclosed whites', () => {
  const png = source(120, 120, [255, 255, 255, 255]);
  rect(png, 10, 10, 40, 40); rect(png, 20, 20, 20, 20, [255, 255, 255, 255]);
  rect(png, 70, 70, 20, 20);
  const result = extract(png);
  assert.equal(result.background, '#ffffff'); assert.equal(result.images.length, 2);
  assert.match(result.warnings[0], /cannot be distinguished/);
  const crop = PNG.sync.read(result.images[0].png);
  assert.deepEqual([...crop.data.subarray((20 * 40 + 20) * 4, (20 * 40 + 20) * 4 + 4)], [255, 255, 255, 255]);
});

test('preserves low alpha, detached details and isolated speckles for review', () => {
  const png = source();
  rect(png, 20, 20, 40, 40, [100, 80, 30, 1]);
  rect(png, 25, 16, 2, 2); rect(png, 100, 100, 1, 1);
  const result = extract(png);
  assert.equal(result.images.length, 2);
  assert.equal(result.images[0].parts, 2);
  assert.equal(result.images[0].pixels, 1604);
  assert.match(result.images[1].warnings.join(), /speckle/);
  assert.equal(PNG.sync.read(result.images[0].png).data[(4 * 40 + 10) * 4 + 3], 1);
});

test('flags a thin bridge between touching designs without inventing a split', () => {
  const png = source();
  rect(png, 10, 20, 30, 30); rect(png, 60, 20, 30, 30); rect(png, 40, 35, 20, 1);
  const result = extract(png);
  assert.equal(result.images.length, 1); assert.equal(result.images[0].pixels, 1820);
  assert.match(result.images[0].warnings.join(), /Narrow joins/);
});

test('interleaved bounding boxes do not contaminate either crop', () => {
  const png = source();
  rect(png, 10, 10, 60, 5); rect(png, 10, 10, 5, 60); rect(png, 10, 65, 60, 5);
  rect(png, 30, 30, 15, 15, [10, 200, 90, 255]);
  const result = extract(png);
  assert.equal(result.images.length, 2);
  for (const image of result.images) assert.match(image.warnings.join(), /overlap/);
  const outer = PNG.sync.read(result.images[0].png);
  assert.equal(outer.data[(25 * 60 + 25) * 4 + 3], 0);
});

test('rejects blank, malformed and opaque nonuniform backgrounds', () => {
  assert.throws(() => extract(source()), /No separate artwork/);
  assert.throws(() => extract(source(10, 10, [255, 255, 255, 255])), /No separate artwork/);
  assert.throws(() => extractStickerArtwork(new Uint8Array([1, 2, 3])), /PNG/);
  const png = source(40, 40, [255, 255, 255, 255]); rect(png, 0, 0, 20, 40);
  assert.throws(() => extract(png), /uniform background/);
  assert.throws(() => extractStickerArtwork(pngFixture(16).bytes), /16-bit colors and faint alpha/);
});

test('pages the numbered gallery and processes large input outside the host event loop', async () => {
  const png = source(1200, 1200);
  for (let i = 0; i < 17; i++) rect(png, (i % 5) * 240 + 10, Math.floor(i / 5) * 240 + 10, 150, 150);
  const bytes = new Uint8Array(PNG.sync.write(png));
  let ticks = 0; const timer = setInterval(() => ticks++, 1);
  try {
    const task = extractStickerArtworkInWorker(bytes);
    assert.equal(bytes.length, 0);
    const result = await task;
    assert.equal(result.images.length, 17); assert.equal(result.contactSheets.length, 2);
    assert.equal(PNG.sync.read(Buffer.from(result.contactSheets[1])).width, 180);
    assert.ok(ticks > 1);
  } finally { clearInterval(timer); }
});
