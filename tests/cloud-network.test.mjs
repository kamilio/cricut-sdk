import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { CricutCloudClient, createCricutSDK, createStickerPixSheets, graphicGroup, processCutPaths,
  encodeNative, decodeCanvas, IMAGE_MEDIA_TYPE } from '../dist/index.js';

const settings = { settings10: Buffer.alloc(48, 7).toString('base64') };
const path = 'M0 0L200 0L200 300L0 300Z';
const ref = (index = 0) => ({ imageId: -1 - index, imageUuid: 'uuid', fileName: 'print.png' });
function image(reference, accountSettings = settings) {
  return { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'source', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: processCutPaths([path], accountSettings, 'encrypt')[0],
      LayerNativeSize: { Width: 200, Height: 300 }, LayerImageDetails: [{ ImageSourceId: reference.imageId, ImageSourceUuid: reference.imageUuid }],
      LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { ImageSourceUuid: reference.imageUuid,
        PrintMetaData: { FileName: reference.fileName, FillSize: { Width: 200, Height: 300 } } } } } }]) };
}
function canvas(references, accountSettings = settings) {
  return createStickerPixSheets('network', references.map((reference, i) => ({ name: String(i), width: .8, height: 1.2,
    image: image(reference, accountSettings) })), 'user')[0];
}
function bitmap(color = 0) {
  const png = new PNG({ width: 200, height: 300 });
  png.data.fill(color);
  return PNG.sync.write(png);
}
const png = bitmap();
const pngResponse = bytes => new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
const nativeResponse = reference => new Response(encodeNative('ImageBody', image(reference)), { headers: { 'Content-Type': IMAGE_MEDIA_TYPE } });
function buildOptions(references) {
  const manifest = { name: 'network', images: references.map((reference, i) => ({ name: String(i), width: .8, height: 1.2, ...reference })) };
  const files = new Map();
  return { manifest, files, fs: { readFile: async () => JSON.stringify(manifest), mkdir: async () => {},
    writeFile: async (file, bytes) => { files.set(file, bytes); }, rm: async () => {} } };
}

for (const operation of ['preview', 'build']) {
  test(`${operation} overlaps reads, bounds in-flight buffers and preserves input order`, { timeout: 10_000 }, async t => {
    const references = Array.from({ length: 8 }, (_, i) => ref(i));
    const releases = references.map(() => Promise.withResolvers());
    t.after(() => releases.forEach(gate => gate.resolve()));
    const waves = [Promise.withResolvers(), Promise.withResolvers()];
    const bytes = references.map((reference, i) => operation === 'preview' ? bitmap(i + 1) : encodeNative('ImageBody', image(reference)));
    let started = 0, active = 0, peak = 0, allocated = 0, peakAllocated = 0, settingsReads = 0;
    const calls = [];
    const options = { getAuth: () => ({ accessToken: 'local-only', userUuid: 'user' }), fetch: async (url, init) => {
      const u = new URL(url); calls.push(u.pathname);
      assert.equal(init.method, undefined);
      if (u.pathname === '/v4/Users/Settings') { settingsReads++; return Response.json(settings); }
      if (operation === 'preview' && u.hostname === 'apis.cricut.com') {
        const imageId = u.pathname.split('/')[4];
        return Response.json({ layerFillUrl: `https://assets.cricut.com/${-Number(imageId) - 1}.png` });
      }
      const index = operation === 'preview' ? Number(u.pathname.slice(1).split('.')[0]) : -Number(u.pathname.split('/')[4]) - 1;
      if (operation === 'preview') assert.equal(init.headers, undefined);
      const buffer = Buffer.from(bytes[index]);
      active++; allocated += buffer.length; peak = Math.max(peak, active); peakAllocated = Math.max(peakAllocated, allocated);
      started++;
      if (started === 4) waves[0].resolve();
      if (started === 8) waves[1].resolve();
      await releases[index].promise;
      active--; allocated -= buffer.length;
      return operation === 'preview' ? pngResponse(buffer) : new Response(buffer, { headers: { 'Content-Type': IMAGE_MEDIA_TYPE } });
    } };
    const build = buildOptions(references);
    const sheet = canvas(references);
    const promise = operation === 'preview' ? new CricutCloudClient(options).getStickerPixArtwork(sheet) :
      createCricutSDK({ ...options, fs: build.fs }).stickers.build({ file: '/manifest.json', destination: '/sheets' });
    await waves[0].promise;
    assert.equal(started, 4);
    assert.equal(settingsReads, operation === 'preview' ? 1 : 0);
    for (const i of [3, 2, 1, 0]) releases[i].resolve();
    await waves[1].promise;
    assert.equal(active, 4);
    for (const i of [7, 6, 5, 4]) releases[i].resolve();
    const result = await promise;
    assert.equal(peak, 4); assert.equal(active, 0); assert.equal(allocated, 0);
    assert(peakAllocated <= 4 * Math.max(...bytes.map(b => b.length)));
    assert.equal(calls.length, operation === 'preview' ? 17 : 8);
    if (operation === 'preview') {
      assert.deepEqual(result.map(a => a.graphicId), sheet.CanvasRootGraphic.GraphicContainer.Children.map(g => g.GraphicId));
      result.forEach((a, i) => { assert.equal(a.cutPath, path); assert.deepEqual(a.png, new Uint8Array(bytes[i])); });
    } else {
      const groups = [...build.files.values()].flatMap(bytes => decodeCanvas(bytes).CanvasRootGraphic.GraphicContainer.Children);
      assert.deepEqual(groups.map(g => g.DisplayName), references.map((_, i) => String(i)));
      groups.forEach((g, i) => {
        const layer = g.GraphicContainer.Children[0].GraphicContainer.Children[0].LayerGraphic;
        assert.equal(layer.LayerImageDetails[0].ImageSourceId, references[i].imageId);
      });
    }
  });

  test(`${operation} stops queued reads on failure and waits for active reads before rejecting`, { timeout: 10_000 }, async t => {
    const references = Array.from({ length: 8 }, (_, i) => ref(i));
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    let started = 0, active = 0, settled = false;
    const options = { getAuth: () => ({ accessToken: 'local-only', userUuid: 'user' }), fetch: async url => {
      const u = new URL(url);
      if (u.pathname === '/v4/Users/Settings') return Response.json(settings);
      if (operation === 'preview' && u.hostname === 'apis.cricut.com') {
        return Response.json({ layerFillUrl: `https://assets.cricut.com/${u.pathname.split('/')[4]}.png` });
      }
      const index = started++; active++;
      if (started === 4) ready.resolve();
      await ready.promise;
      if (index > 0) await release.promise;
      active--;
      return index === 0 ? new Response(null, { status: 503 }) : operation === 'preview' ? pngResponse(png) : nativeResponse(ref(index));
    } };
    const build = buildOptions(references);
    const promise = operation === 'preview' ? new CricutCloudClient(options).getStickerPixArtwork(canvas(references)) :
      createCricutSDK({ ...options, fs: build.fs }).stickers.build({ file: '/manifest.json', destination: '/sheets' });
    promise.then(() => { settled = true; }, () => { settled = true; });
    const rejection = assert.rejects(promise, /503/);
    await ready.promise; await setImmediate();
    assert.equal(settled, false); assert.equal(active, 3); assert.equal(started, 4);
    release.resolve(); await rejection;
    assert.equal(active, 0); assert.equal(started, 4); assert.equal(build.files.size, 0);
  });
}

test('preview deduplicates exact references only, including the legacy empty GUID', async () => {
  const references = [ref(), ref(), { ...ref(), imageId: -2 }, { ...ref(), imageUuid: 'other' },
    { ...ref(), fileName: 'other.png' }, { ...ref(), imageUuid: '' }, { ...ref(), imageUuid: '00000000-0000-0000-0000-000000000000' }];
  const reads = [], client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'local-only' }), fetch: async url => {
    const u = new URL(url);
    if (u.pathname === '/v4/Users/Settings') return Response.json(settings);
    if (u.hostname === 'apis.cricut.com') { reads.push(u.pathname); return Response.json({ layerFillUrl: 'https://assets.cricut.com/print.png' }); }
    return pngResponse(png);
  } });
  const result = await client.getStickerPixArtwork(canvas(references));
  assert.equal(reads.length, 5); assert.equal(new Set(reads).size, 5);
  assert.equal(new Set(result.map(a => a.png)).size, 5);
  assert.strictEqual(result[0].png, result[1].png);
  assert.strictEqual(result[5].png, result[6].png);
});

test('preview refetches images and settings for every operation and current account', async () => {
  let account = 'first', accountSettings = settings, bytes = png;
  const auths = [], reads = [], client = new CricutCloudClient({ getAuth: () => ({ accessToken: account }), fetch: async (url, init) => {
    const u = new URL(url); reads.push(u.pathname);
    if (u.hostname === 'apis.cricut.com') auths.push(init.headers.get('Authorization'));
    if (u.pathname === '/v4/Users/Settings') return Response.json(accountSettings);
    if (u.hostname === 'apis.cricut.com') return Response.json({ layerFillUrl: 'https://assets.cricut.com/print.png' });
    return pngResponse(bytes);
  } });
  const references = Array.from({ length: 8 }, () => ref());
  const first = await client.getStickerPixArtwork(canvas(references));
  account = 'second'; accountSettings = { settings10: Buffer.alloc(48, 9).toString('base64') }; bytes = bitmap(99);
  const second = await client.getStickerPixArtwork(canvas(references, accountSettings));
  assert.deepEqual(auths, ['Bearer first', 'Bearer first', 'Bearer second', 'Bearer second']);
  assert.equal(reads.length, 6);
  assert.equal(new Set(first.map(a => a.png)).size, 1); assert.equal(new Set(second.map(a => a.png)).size, 1);
  assert.notStrictEqual(first[0].png, second[0].png); assert.deepEqual(second[0].png, new Uint8Array(bytes));
  assert(second.every(a => a.cutPath === path));
});

test('build shares exact native reads only within one build and validates sizes before reads', async () => {
  const references = [ref(), ref(), ref(1), { ...ref(), imageUuid: 'other' }];
  const build = buildOptions(references), reads = [], sdk = createCricutSDK({ fs: build.fs,
    getAuth: () => ({ accessToken: 'local-only', userUuid: 'user' }), fetch: async url => {
      reads.push(new URL(url).pathname); return nativeResponse(ref());
    } });
  await sdk.stickers.build({ file: '/manifest.json', destination: '/sheets' });
  assert.equal(reads.length, 3); assert.equal(new Set(reads).size, 3);
  await sdk.stickers.build({ file: '/manifest.json', destination: '/second' });
  assert.equal(reads.length, 6);
  build.manifest.images[3].width = 0;
  await assert.rejects(sdk.stickers.build({ file: '/manifest.json', destination: '/invalid' }));
  assert.equal(reads.length, 6);
});
