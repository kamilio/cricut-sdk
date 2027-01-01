import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PNG } from 'pngjs';
import { CricutCloudClient, IMAGE_MEDIA_TYPE } from '../dist/client.js';
import { encodeNative, graphicGroup, processCutPaths } from '../dist/native.js';
import { extractStickers, prepareStickers } from '../dist/sticker-workflow.js';

const settings = { settings10: Buffer.from(Array.from({ length: 48 }, (_, i) => i + 1)).toString('base64') };
const diskFull = () => Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
const adapter = { ...fs, readBytes: fs.readFile };

async function fixture(t) {
  await fs.mkdir('out/audit-adversarial', { recursive: true });
  const dir = await fs.mkdtemp('out/audit-adversarial/filesystem-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.png'), destination = join(dir, 'project');
  const png = new PNG({ width: 64, height: 64 });
  for (let y = 8; y < 56; y++) for (let x = 8; x < 56; x++) png.data.set([80, 160, 40, 255], (y * 64 + x) * 4);
  await fs.writeFile(source, PNG.sync.write(png));
  const extracted = await extractStickers(adapter, source, destination);
  let uploaded, requests = 0;
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'fixture', userUuid: 'owner' }), fetch: async (url, init) => {
    requests++;
    const { pathname, hostname } = new URL(url);
    if (pathname === '/imagegenerator/v3/uploads/images') {
      uploaded = Buffer.from(await init.body.get('image').arrayBuffer());
      return Response.json({ image_id: -1, image_uuid: 'image-1' });
    }
    if (pathname === '/v4/Users/Settings') return Response.json(settings);
    if (pathname === '/canvas/v5/images/-1/image-1') {
      const { width, height } = PNG.sync.read(uploaded);
      const path = processCutPaths([`M0 0L${width} 0L${width} ${height}L0 ${height}Z`], settings, 'encrypt')[0];
      const image = { ImageRootGraphic: graphicGroup('upload', [{ GraphicId: 'layer', Transform: { A: 1, D: 1 }, Visible: true,
        LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from(path, 'base64'), LayerNativeSize: { Width: width, Height: height },
          LayerImageDetails: [{ ImageSourceId: -1, ImageSourceUuid: 'image-1' }], LayerFill: { FillType: 2, FillRule: 2,
            FillBitmap: { ImageSourceUuid: 'image-1', PrintMetaData: { FileName: 'print.png', FillSize: { Width: width, Height: height } } } } } }]) };
      return new Response(encodeNative('ImageBody', image), { headers: { 'content-type': IMAGE_MEDIA_TYPE } });
    }
    if (pathname === '/canvas/v5/images/-1/image-1/layerfillUrl/print.png') return Response.json({ layerFillUrl: 'https://assets.cricut.com/print.png' });
    if (hostname === 'assets.cricut.com') return new Response(uploaded, { headers: { 'content-type': 'image/png' } });
    throw Error(`Unexpected HTTP request ${init.method || 'GET'} ${pathname}`);
  } });
  return { ...extracted, source, destination, client, requests: () => requests,
    read: async () => JSON.parse(await fs.readFile(extracted.manifest, 'utf8')) };
}

test('exclusive workflow locks need no payload write that can leave a partial lock', async t => {
  const f = await fixture(t);
  const fault = { ...adapter, writeFile: async (path, data, options) => {
    if (path.endsWith('.lock') && data.length) {
      await fs.writeFile(path, data.slice(0, 1), options);
      throw diskFull();
    }
    return fs.writeFile(path, data, options);
  } };
  await assert.rejects(prepareStickers(f.client, fault, f.manifest, undefined, { maxSize: 10 }), /does not fit/);
  await assert.rejects(fs.stat(`${f.manifest}.lock`), { code: 'ENOENT' });
  assert.equal(f.requests(), 0);
});

test('failed exclusive lock acquisition preserves the existing lock and manifest', async t => {
  const f = await fixture(t), lock = `${f.manifest}.lock`, bytes = await fs.readFile(f.manifest);
  await fs.writeFile(lock, 'another operation owns this lock');
  await assert.rejects(prepareStickers(f.client, adapter, f.manifest), { code: 'EEXIST' });
  assert.equal(await fs.readFile(lock, 'utf8'), 'another operation owns this lock');
  assert.deepEqual(await fs.readFile(f.manifest), bytes);
  assert.equal(f.requests(), 0);
});

for (const extension of ['pb', 'png']) {
  test(`a partially written sheet ${extension} is removed after write failure`, async t => {
    const f = await fixture(t);
    const original = await fs.readdir(f.destination);
    let injected = false;
    const fault = { ...adapter, writeFile: async (path, data, options) => {
      if (basename(path).startsWith('sheet-') && path.endsWith(`.${extension}`)) {
        injected = true;
        await fs.writeFile(path, data.subarray(0, 32), options);
        throw diskFull();
      }
      return fs.writeFile(path, data, options);
    } };
    await assert.rejects(prepareStickers(f.client, fault, f.manifest), { code: 'ENOSPC' });
    assert(injected);
    assert.deepEqual((await fs.readdir(f.destination)).sort(), original.sort());
    assert.equal((await f.read()).prepared, undefined);
  });

  test(`an existing sheet ${extension} survives exclusive-write failure`, async t => {
    const f = await fixture(t);
    const original = await fs.readdir(f.destination), sentinel = Buffer.from('preexisting file must survive');
    let collision;
    const fault = { ...adapter, writeFile: async (path, data, options) => {
      if (basename(path).startsWith('sheet-') && path.endsWith(`.${extension}`)) {
        collision = path;
        await fs.writeFile(path, sentinel, { flag: 'wx' });
      }
      return fs.writeFile(path, data, options);
    } };
    await assert.rejects(prepareStickers(f.client, fault, f.manifest), { code: 'EEXIST' });
    assert(collision);
    assert.deepEqual(await fs.readFile(collision), sentinel);
    assert.deepEqual((await fs.readdir(f.destination)).sort(), [...original, basename(collision)].sort());
    assert.equal((await f.read()).prepared, undefined);
  });
}

test('failed preparation manifest rename preserves the previous preparation and all its proofs', async t => {
  const f = await fixture(t);
  await prepareStickers(f.client, adapter, f.manifest);
  const previous = await f.read(), files = await fs.readdir(f.destination);
  const artifacts = new Map();
  for (const sheet of previous.prepared.sheets) for (const entry of [sheet, sheet.preview])
    artifacts.set(entry.file, await fs.readFile(join(f.destination, entry.file)));
  let injected = false;
  const fault = { ...adapter, rename: async (from, to) => {
    const pending = JSON.parse(await fs.readFile(from, 'utf8'));
    if (to === f.manifest && pending.prepared?.approval !== previous.prepared.approval) {
      injected = true;
      throw Object.assign(new Error('injected manifest rename failure'), { code: 'EIO' });
    }
    return fs.rename(from, to);
  } };
  await assert.rejects(prepareStickers(f.client, fault, f.manifest, undefined, { quantity: 2 }), /injected manifest rename failure/);
  assert(injected, 'failure must occur while publishing the new preparation');
  assert.deepEqual((await f.read()).prepared, previous.prepared);
  for (const [file, bytes] of artifacts) assert.deepEqual(await fs.readFile(join(f.destination, file)), bytes);
  assert.deepEqual((await fs.readdir(f.destination)).sort(), files.sort());
});

test('an extraction write abort removes the newly created project directory', async t => {
  const f = await fixture(t), destination = join(f.destination, '..', 'aborted-extraction');
  const abort = Object.assign(new Error('injected extraction abort'), { name: 'AbortError' });
  let injected = false;
  const fault = { ...adapter, writeFile: async (path, data, options) => {
    if (basename(path) === 'sticker-001.png') {
      injected = true;
      await fs.writeFile(path, data.subarray(0, 32), options);
      throw abort;
    }
    return fs.writeFile(path, data, options);
  } };
  await assert.rejects(extractStickers(fault, f.source, destination), error => error === abort);
  assert(injected);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  assert.equal(f.requests(), 0);
});
