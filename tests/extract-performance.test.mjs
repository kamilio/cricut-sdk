import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import { extractStickerArtworkInWorker } from '../dist/preview-worker.js';

// Reproducible high-entropy artwork, rather than easily compressed flat squares.
// Timing is diagnostic, never a flaky hardware-dependent pass threshold.
test('extracts a 2048px sheet with 16 textured designs in one isolated pass', async t => {
  const input = new PNG({ width: 2048, height: 2048 });
  let seed = 17;
  for (let i = 0; i < 16; i++) for (let y = 0; y < 400; y++) for (let x = 0; x < 400; x++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const p = (((i >> 2) * 512 + 56 + y) * input.width + (i % 4) * 512 + 56 + x) * 4;
    input.data[p] = seed & 255; input.data[p + 1] = seed >>> 8 & 255; input.data[p + 2] = seed >>> 16 & 255; input.data[p + 3] = 255;
  }
  const bytes = PNG.sync.write(input), before = process.memoryUsage();
  const start = performance.now(), cpu = process.cpuUsage();
  const result = await extractStickerArtworkInWorker(new Uint8Array(bytes));
  const duration = performance.now() - start, usage = process.cpuUsage(cpu);
  assert.equal(result.images.length, 16);
  assert.equal(result.images.reduce((sum, image) => sum + image.pixels, 0), 16 * 400 * 400);
  assert(result.images.every(i => i.pixelWidth === 400 && i.pixelHeight === 400));
  assert.equal(result.contactSheets.length, 1);
  t.diagnostic(JSON.stringify({ inputPixels: 2048 ** 2, inputBytes: bytes.length, durationMs: Math.round(duration),
    processCpuMs: Math.round((usage.user + usage.system) / 1000), processPeakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    parentArrayBufferDeltaMiB: Math.round((process.memoryUsage().arrayBuffers - before.arrayBuffers) / 1048576) }));
});
