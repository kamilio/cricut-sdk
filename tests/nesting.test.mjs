import assert from 'node:assert/strict';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { CricutCloudClient, createStickerPixSheets, graphicGroup, nestStickerPixSheets, renderStickerPix,
  validateStickerPix, encodeCanvas, decodeCanvas, STICKERPIX } from '../dist/index.js';
import { dilateMask, rotateMask } from '../dist/preview.js';

function fixture(paths, width = 2.9, height = 3.4, keepUpright = true) {
  const images = paths.map((path, i) => ({
    png: new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="290" height="340"><path d="${path}" fill="red"/></svg>`, { font: { loadSystemFonts: false } }).render().asPng(),
    image: { ImageRootGraphic: graphicGroup('source', [{ GraphicId: `image-${i}`, Transform: { A: 1, D: 1 }, Visible: true,
      LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encoded'), LayerNativeSize: { Width: 290, Height: 340 },
        LayerFill: { FillType: 2, FillRule: 1, FillBitmap: { ImageSourceUuid: `image-${i}`, PrintMetaData: { FileName: 'print.png', FillSize: { Width: 290, Height: 340 } } } } } }]) }
  }));
  const canvases = createStickerPixSheets('nest', images.map(({ image }, i) => ({ name: String(i), image, width, height, keepUpright })), 'user');
  const artwork = canvases.flatMap(c => c.CanvasRootGraphic.GraphicContainer.Children.map(g => ({
    graphicId: g.GraphicId, png: images[Number(g.DisplayName)].png, cutPath: paths[Number(g.DisplayName)]
  })));
  return { canvases, artwork };
}
const l = 'M 0 0 L 290 0 L 290 14 L 14 14 L 14 340 L 0 340 Z';
const reverseL = 'M 276 0 L 290 0 L 290 340 L 0 340 L 0 326 L 276 326 Z';
const rectangle = 'M 0 0 L 290 0 L 290 340 L 0 340 Z';

test('contour nesting saves a sheet, preserves artwork and verifies native round trips', () => {
  const f = fixture([l, reverseL]), original = f.canvases.map(encodeCanvas);
  assert.equal(f.canvases.length, 2);
  const result = nestStickerPixSheets(f.canvases, f.artwork, true);
  assert.equal(result.afterSheets, 1); assert.equal(result.unchanged, false);
  const canvas = decodeCanvas(encodeCanvas(result.canvases[0]));
  assert.equal(validateStickerPix(canvas).ok, false); // Bounding boxes alone cannot prove this layout.
  assert.equal(renderStickerPix(canvas, f.artwork).report.ok, true);
  assert(result.reports[0].stickers.every(p => p.rotation === 0));
  assert.deepEqual(f.canvases.map(encodeCanvas), original);
  const originals = f.canvases.flatMap(c => c.CanvasRootGraphic.GraphicContainer.Children);
  for (const g of canvas.CanvasRootGraphic.GraphicContainer.Children) {
    const before = originals.find(o => o.GraphicId === g.GraphicId);
    const { Transform: _, ...rest } = g, { Transform: __, ...expected } = before;
    assert.deepEqual(rest, expected);
  }
  const again = nestStickerPixSheets(f.canvases, f.artwork, true);
  assert.deepEqual(again.reports.map(r => r.stickers), result.reports.map(r => r.stickers));
  assert.deepEqual(again.previews, result.previews);
});

test('proof rejects actual silhouette collision and insufficient cut clearance', () => {
  const f = fixture([l, reverseL]);
  const nested = nestStickerPixSheets(f.canvases, f.artwork, true).canvases[0];
  const children = nested.CanvasRootGraphic.GraphicContainer.Children;
  // Put the second L directly on the first, where their top-right and bottom-left tips collide.
  children[1].Transform = structuredClone(children[0].Transform);
  assert.equal(validateStickerPix(nested).geometryOk, true);
  assert.match(renderStickerPix(nested, f.artwork).report.errors.join(), /contours overlap/);
  const squares = fixture([rectangle, rectangle], .5, .5);
  const [a, b] = squares.canvases[0].CanvasRootGraphic.GraphicContainer.Children;
  b.Transform = { ...a.Transform, E: a.Transform.E + (.5 + 2 * STICKERPIX.border + .03) * 72 };
  assert.match(renderStickerPix(squares.canvases[0], squares.artwork).report.errors.join(), /clearance/);
});

test('nesting never worsens the baseline and honors upright/locked constraints', () => {
  const f = fixture([rectangle]);
  const unchanged = nestStickerPixSheets(f.canvases, f.artwork, true);
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(encodeCanvas(unchanged.canvases[0]), encodeCanvas(f.canvases[0]));
  const turn = fixture([rectangle], 2.34, 3.34, false);
  assert.equal(validateStickerPix(turn.canvases[0]).stickers[0].rotation, 90);
  const upright = nestStickerPixSheets(turn.canvases, turn.artwork, true);
  assert(upright.reports[0].stickers.every(s => s.rotation === 0));
  assert.equal(upright.afterSheets, 1);
  turn.canvases[0].CanvasRootGraphic.GraphicContainer.Children[0].LockedType = 1;
  assert.throws(() => nestStickerPixSheets(turn.canvases, turn.artwork), /Unlock/);
  const impossible = fixture([rectangle], 4, 2, false);
  assert.throws(() => nestStickerPixSheets(impossible.canvases, impossible.artwork, true), /No verified contour layout/);
  assert.throws(() => nestStickerPixSheets([], []));
});

test('square dilation and quarter-turn match independent integer geometry', () => {
  const input = Uint8Array.from([1, 0, 0, 0, 0, 1]);
  const d = dilateMask(input, 3, 2, 2);
  for (let y = 0; y < d.height; y++) for (let x = 0; x < d.width; x++) {
    const expected = [[2, 2], [4, 3]].some(([px, py]) => Math.abs(x - px) <= 2 && Math.abs(y - py) <= 2);
    assert.equal(Boolean(d.data[y * d.width + x]), expected);
  }
  assert.deepEqual([...rotateMask(input, 3, 2).data], [0, 1, 0, 0, 1, 0]);
});

test('cloud creation checks nested contours before any write', async () => {
  const f = fixture([l, reverseL]);
  const nested = nestStickerPixSheets(f.canvases, f.artwork, true).canvases[0];
  const writes = [];
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'token' }), fetch: async (url, options) => {
    writes.push(options.method); return Response.json({ canvasId: 'new' });
  } });
  client.getStickerPixArtwork = async () => f.artwork;
  await client.createCanvas(nested);
  assert.deepEqual(writes, ['POST']);
  const children = nested.CanvasRootGraphic.GraphicContainer.Children;
  children[1].Transform = structuredClone(children[0].Transform);
  await assert.rejects(client.createCanvas(nested), /contours overlap/);
  assert.deepEqual(writes, ['POST']);
});

test('nest command resolves manifest paths and protects existing files', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { createSDK } = await import('toolcraft/sdk');
  const { createRoot } = await import('../dist/index.js');
  const f = fixture([l, reverseL]);
  const client = new CricutCloudClient();
  client.getStickerPixArtwork = async canvas => {
    const ids = new Set(canvas.CanvasRootGraphic.GraphicContainer.Children.map(g => g.GraphicId));
    return f.artwork.filter(a => ids.has(a.graphicId));
  };
  const sdk = createSDK(createRoot(client));
  const dir = await mkdtemp(join(process.cwd(), '.cricut-test-nesting-'));
  try {
    for (const [i, canvas] of f.canvases.entries()) await writeFile(join(dir, `${i}.pb`), encodeCanvas(canvas));
    const file = join(dir, 'manifest.json'), destination = join(dir, 'nested');
    await writeFile(file, JSON.stringify({ sheets: ['0.pb', '1.pb'], keepUpright: true }));
    const result = await sdk.stickers.nest({ file, destination });
    assert.equal(result.afterSheets, 1);
    const bytes = await readFile(result.sheets[0].file);
    assert.equal((await sdk.stickers.check({ file: result.sheets[0].file })).ok, true);
    await assert.rejects(sdk.stickers.nest({ file, destination }), /EEXIST/);
    assert.deepEqual(await readFile(result.sheets[0].file), bytes);
    assert.equal((await readFile(result.sheets[0].preview)).subarray(1,4).toString(), 'PNG');
    await writeFile(file, JSON.stringify({ sheets: ['0.pb'], keepUpright: 'false' }));
    await assert.rejects(sdk.stickers.nest({ file, destination: join(dir, 'bad') }), /boolean/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('nest uses virtual cwd and manifest paths, writes binary proofs and preserves existing output', async () => {
  const { createMemoryFuseFileSystem, readFuseFile, writeFuseFile } = await import('@poe-platform/safe-fs/core');
  const { Shell } = await import('@poe-platform/safe-bash');
  const { baseAgentCommands } = await import('@poe-platform/safe-bash/registry');
  const { toolcraftCommands } = await import('toolcraft/safe-bash');
  const { createRoot } = await import('../dist/index.js');
  const fs = createMemoryFuseFileSystem();
  const f = fixture([rectangle, rectangle]);
  const client = new CricutCloudClient();
  client.getStickerPixArtwork = async canvas => {
    const ids = new Set(canvas.CanvasRootGraphic.GraphicContainer.Children.map(g => g.GraphicId));
    return f.artwork.filter(a => ids.has(a.graphicId));
  };
  const shell = new Shell({ fs, cwd: '/', env: {} }).use(baseAgentCommands()).use(toolcraftCommands(createRoot(client)));
  try {
    assert.equal((await shell.exec('mkdir -p /work/manifests')).exitCode, 0);
    await writeFuseFile(fs, '/work/source.pb', encodeCanvas(f.canvases[0]));
    await writeFuseFile(fs, '/absolute.json', new TextEncoder().encode(JSON.stringify(decodeCanvas(encodeCanvas(f.canvases[1])))));
    await writeFuseFile(fs, '/work/manifests/nest.json', new TextEncoder().encode(JSON.stringify({ sheets: ['../source.pb', '/absolute.json'], keepUpright: true })));
    const command = 'cd /work; cricut stickers nest manifests/nest.json nested --output json';
    const result = await shell.exec(command);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).afterSheets, 2);
    const bytes = await readFuseFile(fs, '/work/nested/sheet-1.pb');
    assert.deepEqual(decodeCanvas(bytes), decodeCanvas(encodeCanvas(f.canvases[0])));
    assert.equal(Buffer.from(await readFuseFile(fs, '/work/nested/sheet-1.png')).subarray(1, 4).toString(), 'PNG');
    const repeated = await shell.exec(command);
    assert.notEqual(repeated.exitCode, 0);
    assert.match(repeated.stderr, /exist/i);
    assert.deepEqual(await readFuseFile(fs, '/work/nested/sheet-1.pb'), bytes);
  } finally { await shell.dispose(); await fs.destroy(); }
});

test('headless clients verify real contour clearance before cloud writes', async () => {
  const f = fixture([rectangle, rectangle], .5, .5);
  const canvas = f.canvases[0], calls = [];
  const client = new CricutCloudClient({ allowNativeHelper: false, getAuth: () => ({ accessToken: 'fixture' }), fetch: async (_url, init) => {
    calls.push(init.method); return Response.json({ canvasId: 'new' });
  } });
  client.getStickerPixArtwork = async () => f.artwork;
  assert.equal((await client.checkStickerPix(canvas)).ok, true);
  await client.createCanvas(canvas);
  assert.deepEqual(calls, ['POST']);
  calls.length = 0;
  const original = structuredClone(canvas);
  assert.equal((await client.previewStickerPix(original)).report.ok, true);
  const [a, b] = canvas.CanvasRootGraphic.GraphicContainer.Children;
  b.Transform = structuredClone(a.Transform);
  assert.equal(validateStickerPix(canvas).geometryOk, true);
  assert(validateStickerPix(canvas).overlappingBounds.length);
  for (const operation of [
    () => client.checkStickerPix(canvas),
    () => client.createCanvas(canvas),
    () => client.updateCanvas('saved', canvas, original)
  ]) await assert.rejects(operation(), /contours overlap|clearance/);
  assert.deepEqual(calls, []);
});


test('unchanged normalized sheets reuse their proof within the operation', () => {
  const f = fixture([rectangle]);
  f.canvases = f.canvases.map(c => decodeCanvas(encodeCanvas(c)));
  const original = f.artwork[0].png;
  let reads = 0;
  Object.defineProperty(f.artwork[0], 'png', { get() { reads++; return original; } });
  const result = nestStickerPixSheets(f.canvases, f.artwork, true);
  const proofReads = reads;
  assert.equal(result.unchanged, true);
  const expected = renderStickerPix(result.canvases[0], f.artwork);
  assert.deepEqual(result.previews, [expected.png]);
  assert.deepEqual(result.reports, [expected.report]);
  assert.equal(proofReads, reads - proofReads, 'unchanged sheet should render once');
});
