import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { createCricutSDK, CricutCloudClient, CANVAS_MEDIA_TYPE, IMAGE_MEDIA_TYPE } from '../dist/index.js';
import { encodeCanvas, decodeCanvas, encodeNative, graphicGroup, processCutPaths } from '../dist/native.js';
import { Workspace } from '../dist/workspace.js';

const settings = { settings10: Buffer.from(Array.from({ length: 48 }, (_, i) => i + 1)).toString('base64') };
function source(count) {
  const width = 1100, height = Math.ceil(count / 4) * 275;
  const png = new PNG({ width, height });
  for (let i = 0; i < count; i++) for (let y = 0; y < 240; y++) for (let x = 0; x < 240; x++)
    png.data.set([60 + i * 7, 200 - i * 5, 90, 255], (((Math.floor(i / 4) * 275 + y + 10) * width) + (i % 4 * 275 + x + 10)) * 4);
  return PNG.sync.write(png);
}
function cloud() {
  const images = new Map(), canvases = new Map(), calls = [];
  let account = 'owner', uploadCount = 0, createCount = 0, active = 0, peak = 0;
  const state = { images, canvases, calls, failUpload: undefined, failVerify: false, failSave: false, uploadGate: undefined,
    get uploadCount() { return uploadCount; }, get createCount() { return createCount; }, get active() { return active; }, get peak() { return peak; },
    set account(value) { account = value; } };
  state.options = { getAuth: () => ({ accessToken: 'fixture-secret', userUuid: account }), fetch: async (url, init = {}) => {
    const u = new URL(url), path = u.pathname, method = init.method || 'GET'; calls.push({ path, method });
    if (u.hostname === 'assets.cricut.com') {
      assert.equal(init.headers, undefined);
      return new Response(images.get(Number(path.slice(1, -4))).png, { headers: { 'content-type': 'image/png' } });
    }
    assert.equal(init.headers.get('Authorization'), 'Bearer fixture-secret');
    if (path === '/v4/Users/Settings') return Response.json(settings);
    if (path === '/imagegenerator/v3/uploads/images') {
      const index = ++uploadCount; active++; peak = Math.max(peak, active);
      try {
        if (state.uploadGate) await state.uploadGate(index);
        const failure = state.failUpload?.(index);
        if (failure === 'lost') throw Error('lost response');
        if (failure) return new Response(null, { status: failure });
        const png = Buffer.from(await init.body.get('image').arrayBuffer());
        const { width, height } = PNG.sync.read(png), id = -index, uuid = `image-${index}`;
        const cut = processCutPaths([`M0 0L${width} 0L${width} ${height}L0 ${height}Z`], settings, 'encrypt')[0];
        const image = { ImageRootGraphic: graphicGroup('upload', [{ GraphicId: `layer-${index}`, Transform: { A: 1, D: 1 }, Visible: true,
          LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from(cut, 'base64'), LayerNativeSize: { Width: width, Height: height },
            LayerImageDetails: [{ ImageSourceId: id, ImageSourceUuid: uuid }], LayerFill: { FillType: 2, FillRule: 2,
              FillBitmap: { ImageSourceUuid: uuid, PrintMetaData: { FileName: 'print.png', FillSize: { Width: width, Height: height } } } } } }]) };
        images.set(id, { image, png });
        return Response.json({ image_id: id, image_uuid: uuid });
      } finally { active--; }
    }
    if (path.startsWith('/canvas/v5/images/')) {
      const id = Number(path.split('/')[4]);
      if (path.includes('/layerfillUrl/')) return Response.json({ layerFillUrl: `https://assets.cricut.com/${id}.png` });
      return new Response(encodeNative('ImageBody', images.get(id).image), { headers: { 'content-type': IMAGE_MEDIA_TYPE } });
    }
    if (path === '/canvas/v5/canvases' && method === 'POST') {
      const id = `canvas-${++createCount}`; canvases.set(id, decodeCanvas(init.body));
      if (state.failSave) throw Error('lost save response');
      // Exercise the list fallback when the creation receipt lacks its legacy ID.
      return Response.json({ canvasId: id });
    }
    if (path === '/canvas/v5/canvases') return Response.json({ canvases: [...canvases.keys()].map((canvasId, i) => ({ canvasId, canvasLegacyId: i + 1 })) });
    if (path.endsWith('/preview')) return new Response(null, { status: 204 });
    if (path.startsWith('/canvas/v5/canvases/')) {
      if (state.failVerify) return new Response(null, { status: 503 });
      return new Response(encodeCanvas(canvases.get(path.split('/').at(-1))), { headers: { 'content-type': CANVAS_MEDIA_TYPE } });
    }
    if (path.startsWith('/projects/Projects/canvasId/')) return Response.json({ id: `project-${path.split('/')[4]}` });
    throw Error(`Unexpected ${method} ${path}`);
  } };
  return state;
}
async function fixture(t, count = 1) {
  await fs.mkdir('out', { recursive: true });
  const dir = await fs.mkdtemp('out/sticker-workflow-test-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.png'), destination = join(dir, 'project');
  await fs.writeFile(file, source(count));
  const api = cloud(), sdk = createCricutSDK(api.options);
  return { dir, file, destination, api, sdk,
    read: async () => JSON.parse(await fs.readFile(join(destination, 'manifest.json'), 'utf8')),
    write: async manifest => fs.writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest)) };
}

test('one PNG becomes 16 crops and two verified, contour-nested sheets with explicit approved saving', { timeout: 60_000 }, async t => {
  const f = await fixture(t, 16);
  const prepared = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, name: 'Food Court', maxSize: 1.2, keepUpright: true });
  assert.equal(prepared.images.length, 16); assert.equal(prepared.sheets.length, 2);
  assert.equal(f.api.uploadCount, 16); assert.equal(f.api.createCount, 0);
  assert(prepared.sheets.every(s => s.report.ok));
  for (const s of prepared.sheets) for (const sticker of s.report.stickers) assert.equal(sticker.rotation, 0);
  assert(prepared.images.every(i => Math.max(i.width, i.height) + .16 <= 1.2 + 1e-7));
  const calls = f.api.calls.length;
  const again = await f.sdk.stickers.prepare({ file: prepared.manifest });
  assert.equal(again.approval, prepared.approval);
  assert(f.api.calls.length > calls, "reuse checks current cloud artwork");
  assert.equal(f.api.uploadCount, 16); assert.equal(f.api.createCount, 0);
  await assert.rejects(f.sdk.stickers.save({ file: prepared.manifest, approve: 'wrong' }), /approval digest/);
  assert.equal(f.api.createCount, 0);
  const saved = await f.sdk.stickers.save({ file: prepared.manifest, approve: prepared.approval });
  assert.equal(saved.verified, true); assert.equal(f.api.createCount, 2);
  assert(saved.sheets.every(s => s.url.startsWith('https://design.cricut.com/landing/project-detail/project-')));
  await f.sdk.stickers.save({ file: prepared.manifest, approve: prepared.approval });
  assert.equal(f.api.createCount, 2, 'resume must not create duplicate projects');
});

test('quantity reuses one upload and a changed preparation invalidates old approval', async t => {
  const f = await fixture(t);
  const prepared = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, quantity: 2 });
  assert.equal(f.api.uploadCount, 1);
  assert.equal(prepared.sheets[0].report.stickers.length, 2);
  const changed = await f.sdk.stickers.prepare({ file: prepared.manifest, quantity: 3, maxSize: .8 });
  assert.equal(f.api.uploadCount, 1); assert.notEqual(changed.approval, prepared.approval);
  assert.equal(changed.sheets[0].report.stickers.length, 3);
  await assert.rejects(f.sdk.stickers.save({ file: prepared.manifest, approve: prepared.approval }), /approval digest/);
  const files = await fs.readdir(f.destination);
  assert.equal(files.filter(p => p.endsWith('.pb')).length, 1, 'old preparation removed');
});

test('four upload slots overlap, drain after rejection, and retain successful receipts for resume', async t => {
  const f = await fixture(t, 6), ready = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  f.api.uploadGate = async i => { if (i === 4) ready.resolve(); await release.promise; };
  f.api.failUpload = i => i === 2 ? 429 : undefined;
  const pending = f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  await ready.promise;
  assert.equal(f.api.active, 4); assert.equal(f.api.uploadCount, 4);
  release.resolve();
  await assert.rejects(pending, /429/);
  assert.equal(f.api.active, 0); assert.equal(f.api.peak, 4); assert.equal(f.api.uploadCount, 4);
  const manifest = await f.read();
  assert.equal(manifest.images.filter(i => i.imageId).length, 3);
  assert(!manifest.images.some(i => i.uploading));
  f.api.failUpload = undefined; f.api.uploadGate = undefined;
  await f.sdk.stickers.prepare({ file: join(f.destination, 'manifest.json') });
  assert.equal(f.api.uploadCount, 7, 'only failed and unstarted images upload');
});

test('lost upload response is recorded and does not silently duplicate on retry', async t => {
  const f = await fixture(t);
  f.api.failUpload = () => 'lost';
  await assert.rejects(f.sdk.stickers.prepare({ file: f.file, destination: f.destination }), /before a response/);
  assert.equal((await f.read()).images[0].uploading, true);
  f.api.failUpload = undefined;
  await assert.rejects(f.sdk.stickers.prepare({ file: join(f.destination, 'manifest.json') }), /upload outcome is unknown/);
  assert.equal(f.api.uploadCount, 1);
});

test('a received save receipt survives failed verification and is reused on retry', async t => {
  const f = await fixture(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  f.api.failVerify = true;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /503/);
  assert.equal((await f.read()).prepared.sheets[0].saved.canvasId, 'canvas-1');
  f.api.failVerify = false;
  const result = await f.sdk.stickers.save({ file: p.manifest, approve: p.approval });
  assert.equal(result.verified, true); assert.equal(f.api.createCount, 1);
});

test('a lost create response blocks duplicate projects on retry', async t => {
  const f = await fixture(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  f.api.failSave = true;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /before a response/);
  f.api.failSave = false;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /unknown outcome/);
  assert.equal(f.api.createCount, 1);
});

test('changed crops, stale manifests, unsafe paths and account changes fail before writes', async t => {
  const f = await fixture(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  const manifest = await f.read(), initial = structuredClone(manifest);
  manifest.images[0].quantity = 2; await f.write(manifest);
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /workflow changed/);
  await f.write(initial); f.api.account = 'different';
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /another Cricut account/);
  f.api.account = 'owner';
  manifest.images[0].file = '../source.png'; await f.write(manifest);
  await assert.rejects(f.sdk.stickers.prepare({ file: p.manifest }), /filenames inside/);
  await f.write(initial);
  await fs.writeFile(join(f.destination, initial.images[0].file), Buffer.from('changed'));
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /Changed artifact/);
  assert.equal(f.api.createCount, 0); assert.equal(f.api.uploadCount, 1);
});

test('account switching between requests is rejected and concurrent prepares cannot overlap', async t => {
  const f = await fixture(t, 4), entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  f.api.uploadGate = async () => { entered.resolve(); await release.promise; };
  const pending = f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  await entered.promise;
  await assert.rejects(f.sdk.stickers.prepare({ file: join(f.destination, 'manifest.json') }), /exist/i);
  f.api.account = 'different'; release.resolve();
  await assert.rejects(pending, /account changed/);
  assert.equal(f.api.calls.filter(c => c.path.startsWith('/canvas/v5/images/')).length, 0);
  assert.equal(f.api.active, 0);
});

test('workflow works end to end in the Safe Bash filesystem, with no manual crop coordinates', { timeout: 30_000 }, async () => {
  const api = cloud(), workspace = new Workspace(new CricutCloudClient(api.options));
  try {
    await workspace.write('/art.png', source(1));
    const command = async text => {
      const r = await workspace.exec(text); assert.equal(r.exitCode, 0, r.stderr); return JSON.parse(r.stdout);
    };
    const p = await command('cricut stickers prepare /art.png /project --name "Memory stickers" --max-size 1.2 --output json');
    assert.equal(api.createCount, 0);
    const saved = await command(`cricut stickers save /project/manifest.json --approve ${p.approval} --output json`);
    assert.equal(saved.verified, true); assert.equal(api.createCount, 1);
    assert.equal((await workspace.exec('test -f /project/manifest.json.lock')).exitCode, 1);
  } finally { await workspace.dispose(); }
});

test('missing or modified proofs and symlinked crops stop before cloud writes', async t => {
  const f = await fixture(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination });
  const manifest = await f.read(), proof = p.sheets[0].preview;
  const bytes = await fs.readFile(proof);
  await fs.unlink(proof);
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /ENOENT/);
  await fs.writeFile(proof, Buffer.from('bad'));
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /Changed artifact/);
  await fs.writeFile(proof, bytes);
  const crop = join(f.destination, manifest.images[0].file), original = await fs.readFile(crop);
  await fs.unlink(crop); await fs.writeFile(`${crop}.original`, original);
  await fs.symlink(`${manifest.images[0].file}.original`, crop);
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }), /symbolic links/);
  assert.equal(f.api.createCount, 0);
});

test('extraction stays offline and quantity zero explicitly excludes a preserved design', async t => {
  const f = await fixture(t, 2);
  const extracted = await f.sdk.stickers.extract({ file: f.file, destination: f.destination });
  assert.equal(f.api.calls.length, 0);
  const manifest = await f.read(); manifest.images[1].quantity = 0; await f.write(manifest);
  const p = await f.sdk.stickers.prepare({ file: extracted.manifest });
  assert.equal(p.sheets[0].report.stickers.length, 1); assert.equal(f.api.uploadCount, 1);
  assert.equal((await fs.stat(join(f.destination, manifest.images[1].file))).isFile(), true);
});

test('impossible sizes reject before uploading and unknown save receipts can be reconciled explicitly', async t => {
  const f = await fixture(t);
  const extracted = await f.sdk.stickers.extract({ file: f.file, destination: f.destination });
  await assert.rejects(f.sdk.stickers.prepare({ file: extracted.manifest, maxSize: 10 }), /does not fit/);
  assert.equal(f.api.uploadCount, 0);
  const p = await f.sdk.stickers.prepare({ file: extracted.manifest });
  f.api.failSave = true;
  await assert.rejects(f.sdk.stickers.save({ file: p.manifest, approve: p.approval }));
  const manifest = await f.read(); manifest.prepared.sheets[0].saved = { canvasId: 'canvas-1' }; await f.write(manifest);
  f.api.failSave = false;
  const result = await f.sdk.stickers.save({ file: p.manifest, approve: p.approval });
  assert.equal(result.verified, true); assert.equal(f.api.createCount, 1);
});

test('nesting many copies across two sheets downloads and decodes each exact cloud reference once', async t => {
  const f = await fixture(t);
  const p = await f.sdk.stickers.prepare({ file: f.file, destination: f.destination, quantity: 16 });
  assert.equal(p.sheets.length, 2); assert.equal(f.api.uploadCount, 1);
  assert.equal(f.api.calls.filter(c => c.path.endsWith('/layerfillUrl/print.png')).length, 1);
  assert.equal(f.api.calls.filter(c => c.path === '/v4/Users/Settings').length, 1);
  assert.equal(f.api.calls.filter(c => c.path === '/-1.png').length, 1);
  assert(p.sheets.every(s => s.report.ok));
});

test('extraction cannot detach source bytes lent by a custom filesystem adapter', async t => {
  const f = await fixture(t), borrowed = new Uint8Array(await fs.readFile(f.file)), original = borrowed.slice();
  const sdk = createCricutSDK({ ...f.api.options, fs: { ...fs,
    readBytes: async file => file === f.file ? borrowed : fs.readFile(file),
    exists: async file => { try { await fs.access(file); return true; } catch { return false; } }
  } });
  await sdk.stickers.extract({ file: f.file, destination: f.destination });
  assert.deepEqual(borrowed, original);
  assert.deepEqual(new Uint8Array(await fs.readFile(join(f.destination, 'source.png'))), original);
});
