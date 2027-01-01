import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PNG } from 'pngjs';
import { CricutCloudClient, CANVAS_MEDIA_TYPE, IMAGE_MEDIA_TYPE } from '../dist/client.js';
import { decodeCanvas, encodeCanvas, encodeNative, graphicGroup, processCutPaths } from '../dist/native.js';
import { Workspace } from '../dist/workspace.js';

const settings = { settings10: Buffer.from(Array.from({ length: 48 }, (_, i) => i + 1)).toString('base64') };
const image = new PNG({ width: 64, height: 64 });
for (let i = 0; i < image.data.length; i += 4) image.data.set([70, 180, 90, 255], i);
const png = PNG.sync.write(image);
const sha256 = createHash('sha256').update(png).digest('hex');
const cut = processCutPaths(['M0 0L64 0L64 64L0 64Z'], settings, 'encrypt')[0];
const prepare = 'cricut stickers prepare /manifest.json --output json';

async function fixture(t, count = 1) {
  const api = { uploads: [], previews: 0, canvases: new Map(), images: new Map(),
    authGate: undefined, uploadGate: undefined, createGate: undefined, release: () => {} };
  const client = new CricutCloudClient({
    getAuth: async () => {
      await api.authGate?.();
      return { userUuid: 'owner', accessToken: 'fixture-token' };
    },
    fetch: async (url, init = {}) => {
      const { pathname: path, hostname } = new URL(url), method = init.method || 'GET';
      if (hostname === 'assets.cricut.com') {
        assert.equal(init.headers, undefined);
        assert(api.images.has(Number(path.slice(1, -4))));
        return new Response(png, { headers: { 'content-type': 'image/png' } });
      }
      assert.equal(new URL(url).origin, 'https://apis.cricut.com');
      assert.equal(init.headers.get('Authorization'), 'Bearer fixture-token');
      if (path === '/v4/Users/Settings') return Response.json(settings);
      if (path === '/imagegenerator/v3/uploads/images') {
        const name = init.body.get('image').name;
        assert.deepEqual(Buffer.from(await init.body.get('image').arrayBuffer()), png);
        const index = api.uploads.length + 1, id = -index, uuid = `image-${index}`;
        const native = { ImageRootGraphic: graphicGroup('upload', [{ GraphicId: `layer-${index}`,
          Transform: { A: 1, D: 1 }, Visible: true, LayerGraphic: {
            LayerOutputType: 3, LayerData: Buffer.from(cut, 'base64'), LayerNativeSize: { Width: 64, Height: 64 },
            LayerImageDetails: [{ ImageSourceId: id, ImageSourceUuid: uuid }],
            LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { ImageSourceUuid: uuid,
              PrintMetaData: { FileName: 'print.png', FillSize: { Width: 64, Height: 64 } } } }
          } }]) };
        api.uploads.push(name); api.images.set(id, native);
        await api.uploadGate?.(index);
        return Response.json({ image_id: id, image_uuid: uuid });
      }
      if (path.startsWith('/canvas/v5/images/')) {
        const id = Number(path.split('/')[4]);
        assert(api.images.has(id));
        if (path.includes('/layerfillUrl/')) return Response.json({ layerFillUrl: `https://assets.cricut.com/${id}.png` });
        return new Response(encodeNative('ImageBody', api.images.get(id)), { headers: { 'content-type': IMAGE_MEDIA_TYPE } });
      }
      if (path === '/canvas/v5/canvases' && method === 'POST') {
        const canvasId = `canvas-${api.canvases.size + 1}`;
        api.canvases.set(canvasId, decodeCanvas(init.body));
        await api.createGate?.();
        return Response.json({ canvasId });
      }
      if (path === '/canvas/v5/canvases')
        return Response.json({ canvases: [...api.canvases.keys()].map((canvasId, i) => ({ canvasId, canvasLegacyId: i + 1 })) });
      if (path.endsWith('/preview')) { api.previews++; return new Response(null, { status: 204 }); }
      if (path.startsWith('/canvas/v5/canvases/')) {
        const canvas = api.canvases.get(path.split('/').at(-1));
        assert(canvas);
        return new Response(encodeCanvas(canvas), { headers: { 'content-type': CANVAS_MEDIA_TYPE } });
      }
      if (path.startsWith('/projects/Projects/canvasId/')) return Response.json({ id: `project-${path.split('/')[4]}` });
      throw Error(`Unexpected ${method} ${url}`);
    }
  });
  const workspace = new Workspace(client);
  t.after(async () => { api.release(); await workspace.dispose(); });
  const manifest = { version: 1, name: 'Cancellation audit', maxSize: .46, keepUpright: false,
    source: { file: 'source.png', sha256, width: 64, height: 64, background: 'transparent' },
    warnings: [], reviews: [], images: Array.from({ length: count }, (_, i) => ({
      file: `crop-${i}.png`, sha256, name: `Sticker ${i}`, quantity: 1,
      pixelWidth: 64, pixelHeight: 64, width: .3, height: .3, warnings: []
    })) };
  await workspace.write('/manifest.json', Buffer.from(JSON.stringify(manifest)));
  await workspace.write('/source.png', png);
  for (const item of manifest.images) await workspace.write(`/${item.file}`, png);
  return { api, workspace,
    read: async () => JSON.parse(Buffer.from(await workspace.read('/manifest.json')).toString()),
    command: async text => {
      const result = await workspace.exec(text);
      assert.equal(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
  };
}

test('aborting active uploads settles receipts, removes the lock, and leaves queued uploads for retry', { timeout: 20_000 }, async t => {
  const f = await fixture(t, 6), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const controller = new AbortController();
  f.api.release = () => release.resolve();
  f.api.uploadGate = async index => {
    if (index === 4) entered.resolve();
    await release.promise;
  };
  const operation = f.workspace.exec(prepare, controller.signal).then(value => value, error => error);
  await entered.promise;
  assert.equal(f.api.uploads.length, 4);
  controller.abort();
  release.resolve();
  const cancelled = await operation;
  assert(cancelled instanceof Error || cancelled.exitCode !== 0);
  const manifest = await f.read();
  assert.equal(f.api.uploads.length, 4, 'the two queued crops must not start after cancellation');
  assert.equal(manifest.images.filter(item => item.imageId).length, 4, 'all received upload receipts survive cancellation');
  assert(manifest.images.every(item => !item.uploading));
  await assert.rejects(f.workspace.read('/manifest.json.lock'), { code: 'ENOENT' });

  f.api.uploadGate = undefined;
  const prepared = await f.command(prepare);
  assert.equal(prepared.sheets.length, 1);
  assert.equal(f.api.uploads.length, 6, 'retry uploads only the two unsent crops');
  assert.equal(new Set(f.api.uploads).size, 6, 'no previously received upload is duplicated');
  await assert.rejects(f.workspace.read('/manifest.json.lock'), { code: 'ENOENT' });
});

test('aborting after lock acquisition but before upload removes the lock and permits retry', { timeout: 20_000 }, async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const controller = new AbortController();
  f.api.release = () => release.resolve();
  // The workflow reads its manifest and acquires the lock before owner auth.
  f.api.authGate = async () => { entered.resolve(); await release.promise; };
  const operation = f.workspace.exec(prepare, controller.signal).then(value => value, error => error);
  await entered.promise;
  controller.abort();
  release.resolve();
  const cancelled = await operation;
  assert(cancelled instanceof Error || cancelled.exitCode !== 0);
  assert.equal(f.api.uploads.length, 0);
  assert((await f.read()).images.every(item => !item.uploading && item.imageId === undefined));
  await assert.rejects(f.workspace.read('/manifest.json.lock'), { code: 'ENOENT' });

  f.api.authGate = undefined;
  assert.equal((await f.command(prepare)).sheets.length, 1);
  assert.deepEqual(f.api.uploads, ['Sticker 0']);
});

test('aborting an active create preserves its receipt and healthy retry does not create again', { timeout: 20_000 }, async t => {
  const f = await fixture(t), prepared = await f.command(prepare);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), controller = new AbortController();
  f.api.release = () => release.resolve();
  f.api.createGate = async () => { entered.resolve(); await release.promise; };
  const save = `cricut stickers save /manifest.json --approve ${prepared.approval} --output json`;
  const operation = f.workspace.exec(save, controller.signal).then(value => value, error => error);
  await entered.promise;
  controller.abort();
  release.resolve();
  const cancelled = await operation;
  assert(cancelled instanceof Error || cancelled.exitCode !== 0);
  const sheet = (await f.read()).prepared.sheets[0];
  assert.equal(f.api.canvases.size, 1);
  assert.equal(sheet.saved?.canvasId, 'canvas-1');
  assert.equal(f.api.previews, 0, 'cancellation settles the receipt without starting another cloud write');
  assert(!sheet.saving);
  await assert.rejects(f.workspace.read('/manifest.json.lock'), { code: 'ENOENT' });

  f.api.createGate = undefined;
  const saved = await f.command(save);
  assert.equal(saved.verified, true);
  assert.equal(f.api.canvases.size, 1);
  assert.equal(saved.sheets[0].canvasId, 'canvas-1');
  assert.equal(f.api.previews, 1);
});
