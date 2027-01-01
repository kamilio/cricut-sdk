import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { createCricutSDK, CANVAS_MEDIA_TYPE, IMAGE_MEDIA_TYPE } from '../../dist/index.js';
import { encodeCanvas, decodeCanvas, encodeNative, graphicGroup, processCutPaths } from '../../dist/native.js';

const settings = { settings10: Buffer.from(Array.from({ length: 48 }, (_, i) => i + 1)).toString('base64') };

export async function stickerCloud(t, count = 1) {
  await fs.mkdir('out/audit-saving', { recursive: true });
  const dir = await fs.mkdtemp('out/audit-saving/regression-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.png'), destination = join(dir, 'project');
  const source = new PNG({ width: count * 260, height: 260 });
  for (let i = 0; i < count; i++) for (let y = 10; y < 250; y++) for (let x = 10; x < 250; x++)
    source.data.set([60 + i * 7, 200 - i * 5, 90, 255], (y * source.width + i * 260 + x) * 4);
  await fs.writeFile(file, PNG.sync.write(source));
  const api = { images: new Map(), canvases: new Map(), calls: [], createCount: 0,
    auth: { accessToken: 'fixture-secret', userUuid: 'owner' }, httpHook: undefined, cutPath: undefined, loseCreateResponse: false };
  const sdk = createCricutSDK({ getAuth: () => api.auth, fetch: async (url, init = {}) => {
    const u = new URL(url), path = u.pathname, method = init.method || 'GET';
    api.calls.push({ path, method });
    const intercepted = await api.httpHook?.(u, init);
    if (intercepted) return intercepted;
    if (u.hostname === 'assets.cricut.com') {
      assert.equal(init.headers, undefined);
      const image = api.images.get(Number(path.slice(1, -4)));
      return image ? new Response(image.png, { headers: { 'content-type': 'image/png' } }) : new Response(null, { status: 404 });
    }
    assert.equal(u.origin, 'https://apis.cricut.com');
    assert.equal(init.headers.get('Authorization'), 'Bearer fixture-secret');
    if (path === '/v4/Users/Settings') return Response.json(settings);
    if (path === '/imagegenerator/v3/uploads/images') {
      const png = Buffer.from(await init.body.get('image').arrayBuffer());
      const decoded = PNG.sync.read(png), { width, height } = decoded;
      const index = api.images.size + 1, id = -index, uuid = `image-${index}`;
      const cut = processCutPaths([api.cutPath?.(decoded) ?? `M0 0L${width} 0L${width} ${height}L0 ${height}Z`], settings, 'encrypt')[0];
      const image = { ImageRootGraphic: graphicGroup('upload', [{ GraphicId: `layer-${index}`, Transform: { A: 1, D: 1 }, Visible: true,
        LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from(cut, 'base64'), LayerNativeSize: { Width: width, Height: height },
          LayerImageDetails: [{ ImageSourceId: id, ImageSourceUuid: uuid }], LayerFill: { FillType: 2, FillRule: 2,
            FillBitmap: { ImageSourceUuid: uuid, PrintMetaData: { FileName: 'print.png', FillSize: { Width: width, Height: height } } } } } }]) };
      api.images.set(id, { image, png });
      return Response.json({ image_id: id, image_uuid: uuid });
    }
    if (path.startsWith('/canvas/v5/images/')) {
      const id = Number(path.split('/')[4]), image = api.images.get(id);
      if (!image) return new Response(null, { status: 404 });
      if (path.includes('/layerfillUrl/')) return Response.json({ layerFillUrl: `https://assets.cricut.com/${id}.png` });
      return new Response(encodeNative('ImageBody', image.image), { headers: { 'content-type': IMAGE_MEDIA_TYPE } });
    }
    if (path === '/canvas/v5/canvases' && method === 'POST') {
      const canvasId = `canvas-${++api.createCount}`;
      api.canvases.set(canvasId, decodeCanvas(init.body));
      if (api.loseCreateResponse) throw Error('lost save response');
      return Response.json({ canvasId });
    }
    if (path === '/canvas/v5/canvases')
      return Response.json({ canvases: [...api.canvases.keys()].map((canvasId, i) => ({ canvasId, canvasLegacyId: i + 1 })) });
    if (path.endsWith('/preview')) return new Response(null, { status: 204 });
    if (path.startsWith('/canvas/v5/canvases/'))
      return new Response(encodeCanvas(api.canvases.get(path.split('/').at(-1))), { headers: { 'content-type': CANVAS_MEDIA_TYPE } });
    if (path.startsWith('/projects/Projects/canvasId/')) return Response.json({ id: `project-${path.split('/')[4]}` });
    throw Error(`Unexpected ${method} ${url}`);
  } });
  return { file, destination, api, sdk,
    read: async () => JSON.parse(await fs.readFile(join(destination, 'manifest.json'), 'utf8')),
    write: manifest => fs.writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest)) };
}
