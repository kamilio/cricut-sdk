import assert from 'node:assert/strict';
import test from 'node:test';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import { CricutCloudClient } from '../dist/client.js';
import { createStickerPixSheets } from '../dist/stickerpix.js';
import { graphicGroup } from '../dist/native.js';
import { stickerImageLayer } from '../dist/preview.js';

const path = 'M0 0L32 0L32 32L0 32Z';
const noNetwork = { fetch: async () => assert.fail('Unexpected network request') };
function fixture() {
  const png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>').render().asPng();
  const image = { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'layer', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encrypted'), LayerNativeSize: { Width: 32, Height: 32 },
      LayerImageDetails: [{ ImageSourceId: -123, ImageSourceUuid: 'fixture' }],
      LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { ImageSourceUuid: 'fixture',
        PrintMetaData: { FileName: 'print.png', FillSize: { Width: 32, Height: 32 } } } } } }]) };
  const canvases = [0, 1].map(i => createStickerPixSheets(`Ownership ${i}`, [0, 1].map(j => ({ name: `Square ${j}`, image, width: .2, height: .2 })), 'fixture')[0]);
  return { png, canvases };
}
const artwork = (canvas, png) => canvas.CanvasRootGraphic.GraphicContainer.Children.map(g => ({ graphicId: g.GraphicId, png, cutPath: path }));

test('preview transfers one owned copy of repeated custom artwork and preserves provider bytes', async t => {
  const f = fixture(), provided = new Uint8Array(f.png), client = new CricutCloudClient(noNetwork);
  client.getStickerPixArtwork = async canvas => artwork(canvas, provided);
  let jobs = 0;
  const Worker = workerThreads.Worker;
  t.mock.method(workerThreads, 'Worker', function (...args) {
    const worker = new Worker(...args), postMessage = worker.postMessage.bind(worker);
    worker.postMessage = (job, transfers) => {
      jobs++;
      assert.equal(new Set(job.artwork.map(a => a.png.buffer)).size, 1);
      assert.equal(transfers.length, 1);
      assert.notEqual(job.artwork[0].png.buffer, provided.buffer);
      return postMessage(job, transfers);
    };
    return worker;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await client.previewStickerPix(f.canvases[0])).report.ok, true);
  assert.equal(jobs, 1);
  assert.deepEqual(provided, new Uint8Array(f.png));
});

test('custom artwork snapshots mutable provider storage before its next batch or operation', async () => {
  const f = fixture(), provided = new Uint8Array([0]), client = new CricutCloudClient(noNetwork);
  let calls = 0;
  client.getStickerPixArtwork = async canvas => {
    provided[0] = ++calls;
    return artwork(canvas, provided);
  };
  const first = await client.getStickerPixArtworkForSheets(f.canvases);
  assert.deepEqual(first.map(a => [...a.png]), [[1], [1], [2], [2]]);
  assert.equal(first[0].png, first[1].png);
  assert.equal(first[2].png, first[3].png);
  assert.notEqual(first[0].png.buffer, first[2].png.buffer);
  assert.notEqual(first[0].png.buffer, provided.buffer);
  const next = await client.getStickerPixArtworkForSheets([f.canvases[0]]);
  assert.deepEqual(next.map(a => [...a.png]), [[3], [3]]);
  assert.deepEqual(first.map(a => [...a.png]), [[1], [1], [2], [2]]);
  assert.equal(provided[0], 3);
});

test('custom bitmap providers can reuse PNG storage for different references on separate sheets', async () => {
  const f = fixture(), client = new CricutCloudClient(noNetwork);
  f.canvases.forEach((canvas, i) => {
    for (const g of canvas.CanvasRootGraphic.GraphicContainer.Children) stickerImageLayer(g).LayerImageDetails[0].ImageSourceId = -i - 1;
  });
  const images = ['blue', 'yellow'].map(color => new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${color}"/></svg>`).render().asPng());
  assert.equal(images[0].length, images[1].length);
  const provided = new Uint8Array(images[0].length);
  let reads = 0;
  client.getImageFill = async imageId => {
    reads++;
    provided.set(images[-imageId - 1]);
    return provided;
  };
  client.cutPaths = async encoded => encoded.map(() => path);
  const result = await client.getStickerPixArtworkForSheets(f.canvases);
  assert.equal(reads, 2);
  assert.equal(result.length, 4);
  assert.equal(result[0].png, result[1].png);
  assert.equal(result[2].png, result[3].png);
  assert.notEqual(result[0].png.buffer, result[2].png.buffer);
  assert.deepEqual(Buffer.from(provided), images[1]);
  provided.fill(0);
  result.forEach((entry, i) => assert.deepEqual(Buffer.from(entry.png), images[Math.floor(i / 2)]));
});

for (const kind of ['instance', 'subclass', 'prototype']) test(`${kind} bitmap providers deduplicate references across sheets without retaining bytes between operations`, async t => {
  const f = fixture(), provided = new Uint8Array([1]);
  let reads = 0, batches = 0;
  const getImageFill = async (imageId, imageUuid, fileName) => {
    assert.deepEqual([imageId, imageUuid, fileName], [-123, 'fixture', 'print.png']);
    reads++;
    return provided;
  };
  class CustomClient extends CricutCloudClient { getImageFill(...args) { return getImageFill(...args); } }
  const client = kind === 'subclass' ? new CustomClient(noNetwork) : new CricutCloudClient(noNetwork);
  if (kind === 'instance') client.getImageFill = getImageFill;
  if (kind === 'prototype') t.mock.method(CricutCloudClient.prototype, 'getImageFill', getImageFill);
  client.cutPaths = async (encoded, operation) => {
    batches++;
    assert.equal(operation, 'parse');
    assert.equal(encoded.length, 4);
    return encoded.map(() => path);
  };
  const first = await client.getStickerPixArtworkForSheets(f.canvases);
  assert.equal(reads, 1); assert.equal(batches, 1);
  assert.equal(first.length, 4);
  assert.equal(new Set(first.map(a => a.png)).size, 1);
  assert.notEqual(first[0].png.buffer, provided.buffer);
  provided[0] = 2;
  const next = await client.getStickerPixArtworkForSheets(f.canvases);
  assert.equal(reads, 2); assert.equal(batches, 2);
  assert.deepEqual(first.map(a => [...a.png]), [[1], [1], [1], [1]]);
  assert.deepEqual(next.map(a => [...a.png]), [[2], [2], [2], [2]]);
});
