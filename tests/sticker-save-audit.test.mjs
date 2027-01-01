import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import { PNG } from 'pngjs';
import { decodeCanvas, validateStickerPix } from '../dist/index.js';
import { stickerImageLayer } from '../dist/preview.js';
import { stickerCloud } from './helpers/sticker-cloud.mjs';

async function nested(t) {
  const f = await stickerCloud(t);
  const png = new PNG({ width: 650, height: 360 });
  for (let y = 0; y < 340; y++) for (let x = 0; x < 290; x++) {
    if (x < 14 || y < 14) png.data.set([200, 20, 20, 255], ((y + 10) * 650 + x + 10) * 4);
    if (x >= 276 || y >= 326) png.data.set([20, 20, 200, 255], ((y + 10) * 650 + x + 350) * 4);
  }
  await fs.writeFile(f.file, PNG.sync.write(png));
  f.api.cutPath = ({ data }) => data[3] ? 'M0 0L290 0L290 14L14 14L14 340L0 340Z' : 'M276 0L290 0L290 340L0 340L0 326L276 326Z';
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, maxSize: 3.56, keepUpright: true });
  assert.equal(p.sheets.length, 1);
  assert(validateStickerPix(decodeCanvas(await fs.readFile(p.sheets[0].file))).overlappingBounds.length);
  return { ...f, p };
}

test('expired authentication sends no create and allows a healthy retry', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  f.api.auth.expiresAt = Date.now() - 1000;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /session expired/);
  assert.equal(f.api.createCount, 0);
  assert(!(await f.read()).prepared.sheets[0].saving);
  delete f.api.auth.expiresAt;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 1);
});

test('nested proof failure sends no create and leaves no uncertain save marker', async t => {
  const { p, ...f } = await nested(t);
  f.api.httpHook = url => url.pathname === '/v4/Users/Settings' ? new Response(null, { status: 503 }) : undefined;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /503/);
  assert.equal(f.api.createCount, 0);
  assert(!(await f.read()).prepared.sheets[0].saving);
  f.api.httpHook = undefined;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 1);
});

test('saving a nested sheet performs one fresh proof and downloads each reference once', async t => {
  const { p, ...f } = await nested(t);
  f.api.calls.length = 0;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.calls.filter(c => c.path === '/v4/Users/Settings').length, 1);
  for (const id of f.api.images.keys()) {
    assert.equal(f.api.calls.filter(c => c.path === `/canvas/v5/images/${id}/image-${-id}/layerfillUrl/print.png`).length, 1);
    assert.equal(f.api.calls.filter(c => c.path === `/${id}.png`).length, 1);
  }
  assert.equal(f.api.createCount, 1);
});

test('manual receipt reconciliation resolves the legacy ID belonging to the verified canvas', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  f.api.loseCreateResponse = true;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /before a response/);
  assert.equal(f.api.createCount, 1);
  const manifest = await f.read();
  manifest.prepared.sheets[0].saved = { canvasId: 'canvas-1', legacyCanvasId: 999 };
  await f.write(manifest);
  f.api.loseCreateResponse = false;
  const result = await f.sdk.stickers.save({ file: p.manifest, approve: p.approval });
  assert.equal(result.verified, true);
  assert.equal(result.sheets[0].canvasId, 'canvas-1');
  assert.equal(result.sheets[0].url, 'https://design.cricut.com/landing/project-detail/project-1');
  assert.equal((await f.read()).prepared.sheets[0].saved.legacyCanvasId, 1);
  assert.equal(f.api.createCount, 1);
});

test('approved artwork rejects a fresh single-pixel RGB change before creating a project', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  const image = f.api.images.get(-1), original = image.png;
  const changed = PNG.sync.read(original), pixel = (Math.floor(changed.height / 2) * changed.width + Math.floor(changed.width / 2)) * 4;
  assert.equal(changed.data[pixel + 3], 255);
  changed.data[pixel] ^= 128; // Alpha, cut paths, native references, and local artifacts stay identical.
  image.png = PNG.sync.write(changed);
  f.api.calls.length = 0;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }));
  assert.equal(f.api.createCount, 0);
  assert(f.api.calls.some(c => c.path === '/-1.png'));
  assert(!(await f.read()).prepared.sheets[0].saving);
  image.png = original;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 1);
});

test('same-manifest preparation refreshes changed cloud artwork and requires a new approval', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  const originalPreview = await fs.readFile(p.sheets[0].preview);
  const image = f.api.images.get(-1), changed = PNG.sync.read(image.png);
  for (let i = 0; i < changed.data.length; i += 4) if (changed.data[i + 3]) changed.data[i] ^= 128;
  image.png = PNG.sync.write(changed);
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /Cloud artwork changed/);
  assert.equal(f.api.createCount, 0);

  const refreshed = await f.sdk.stickers.prepare({ file: p.manifest });
  assert.equal(refreshed.manifest, p.manifest);
  assert.notEqual(refreshed.approval, p.approval);
  assert.notDeepEqual(await fs.readFile(refreshed.sheets[0].preview), originalPreview);
  assert.equal(f.api.calls.filter(c => c.path === '/imagegenerator/v3/uploads/images').length, 1);
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /approval digest/);
  assert.equal(f.api.createCount, 0);
  assert.equal((await f.sdk.stickers.save({ file: refreshed.manifest, approve: refreshed.approval })).verified, true);
  assert.equal(f.api.createCount, 1);
});

test('missing fresh cloud artwork rejects before create and recovers when restored', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  f.api.httpHook = url => url.pathname === '/-1.png' ? new Response(null, { status: 404 }) : undefined;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /404/);
  assert.equal(f.api.createCount, 0);
  assert(!(await f.read()).prepared.sheets[0].saving);
  f.api.httpHook = undefined;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 1);
});

test('creating a new canvas sets its preview despite a stale previewSet flag', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  const manifest = await f.read(); manifest.prepared.sheets[0].previewSet = true; await f.write(manifest);
  const result = await f.sdk.stickers.save({ file: p.manifest, approve: p.approval });
  assert.equal(result.verified, true);
  assert.equal(f.api.createCount, 1);
  assert.equal(f.api.calls.filter(c => c.method === 'PUT' && c.path === '/canvas/v5/canvases/canvas-1/preview').length, 1);
});

test('a missing second-sheet proof prevents every project write', async t => {
  const f = await stickerCloud(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, quantity: 16 });
  assert.equal(p.sheets.length, 2);
  const file = p.sheets[1].preview, original = await fs.readFile(file);
  await fs.unlink(file);
  f.api.calls.length = 0;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /ENOENT/);
  assert.equal(f.api.createCount, 0);
  assert(!f.api.calls.some(c => c.method !== 'GET'));
  await fs.writeFile(file, original);
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 2);
});

test('missing artwork on the second sheet prevents creating the first sheet', async t => {
  const f = await stickerCloud(t, 2);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, maxSize: 3.56 });
  assert.equal(p.sheets.length, 2);
  const ids = [];
  for (const sheet of p.sheets) {
    const canvas = decodeCanvas(await fs.readFile(sheet.file));
    ids.push(stickerImageLayer(canvas.CanvasRootGraphic.GraphicContainer.Children[0]).LayerImageDetails[0].ImageSourceId);
  }
  assert.notEqual(ids[0], ids[1]);
  f.api.calls.length = 0;
  f.api.httpHook = url => url.pathname === `/${ids[1]}.png` ? new Response(null, { status: 404 }) : undefined;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /404/);
  assert.equal(f.api.createCount, 0);
  assert(!f.api.calls.some(c => c.method !== 'GET'));
  assert((await f.read()).prepared.sheets.every(s => !s.saving && !s.saved));
  f.api.httpHook = undefined;
  assert.equal((await f.sdk.stickers.save({ file: p.manifest, approve: p.approval })).verified, true);
  assert.equal(f.api.createCount, 2);
});
