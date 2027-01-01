import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import { deflateSync } from 'node:zlib';
import { createRenderer } from '../dist/renderer.js';
import { chunk, png, fixture } from './helpers/png.mjs';
import { Resvg } from '@resvg/resvg-js';
import { createStickerPixSheets, graphicGroup } from '../dist/index.js';
import { renderStickerPix } from '../dist/preview.js';
import { renderStickerPix as reference } from './helpers/preview-reference.mjs';

test('Rust rendering matches the previous pixel pipeline across fractional transforms, rotations and alpha', () => {
  let seed = 7;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 48; i++) {
    const width = 32 + Math.floor(random() * 180), height = 32 + Math.floor(random() * 180);
    const nativeWidth = width + (i % 3 ? random() : 0), nativeHeight = height + (i % 3 ? random() : 0);
    const path = i % 2 ? `M 2 2 C ${width} 2 2 ${height} ${width-2} ${height-2} L 2 ${height-2} Z` :
      `M 1 1 L ${width-1} 1 L ${width-1} ${height-1} L 1 ${height-1} Z M 9 9 L 15 9 L 15 15 L 9 15 Z`;
    const pixels = PNG.sync.read(new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path d="${path}" fill="#3388dd" opacity="${[1, .01, .5, .75][i % 4]}" fill-rule="evenodd"/></svg>`, { font: { loadSystemFonts: false } }).render().asPng());
    const png = PNG.sync.write(pixels, { colorType: [0, 2, 4, 6][i % 4], filterType: i % 5 });
    const image = { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'source', Transform: { A: 1, D: 1 }, Visible: true,
      LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encrypted'), LayerNativeSize: { Width: nativeWidth, Height: nativeHeight },
        LayerImageDetails: [{ ImageSourceId: -123, ImageSourceUuid: 'synthetic' }],
        LayerFill: { FillType: 2, FillRule: i % 3 ? 2 : 1, FillBitmap: { ImageSourceUuid: 'synthetic',
          PrintMetaData: { FileName: 'test.png', FillSize: { Width: width, Height: height } } } } } }]) };
    const iw = .25 + random(), ih = .25 + random();
    const canvas = createStickerPixSheets('oracle', [{ name: 'sticker', image, width: iw, height: ih }], 'synthetic')[0];
    const g = canvas.CanvasRootGraphic.GraphicContainer.Children[0];
    g.GraphicContainer.StickerizedGraphic.Border.Color = '#' + Math.floor(random() * 0xffffff).toString(16).padStart(6, '0');
    if (i % 4 === 0) g.Transform.F = 16 + 2 ** -20 + (i % 3 - 1) * Number.EPSILON * 16;
    if (i % 2) g.Transform = { A: 0, B: 1, C: -1, D: 0, E: g.Transform.E + ih * 72, F: g.Transform.F };
    const artwork = [{ graphicId: g.GraphicId, png, cutPath: path, cachedPrintPath: i % 3 ? path : undefined }];
    const expected = reference(canvas, artwork), actual = renderStickerPix(canvas, artwork);
    const before = PNG.sync.read(expected.png), after = PNG.sync.read(actual.png);
    assert.deepEqual(after.data, before.data, `pixels ${i}`);
    assert.equal(after.width, before.width); assert.equal(after.height, before.height);
    assert.deepEqual(actual.report, expected.report, `report ${i}`);
    assert.deepEqual(actual.footprints, expected.footprints, `footprints ${i}`);
  }
});

function input(bytes) {
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const image = { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'source', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encrypted'), LayerNativeSize: { Width: width + .1, Height: height + .2 },
      LayerImageDetails: [{ ImageSourceId: -123, ImageSourceUuid: 'synthetic' }],
      LayerFill: { FillType: 2, FillRule: 1, FillBitmap: { ImageSourceUuid: 'synthetic',
        PrintMetaData: { FileName: 'test.png', FillSize: { Width: width, Height: height } } } } } }]) };
  const canvas = createStickerPixSheets('formats', [{ name: 'format', image, width: .3, height: .3 }], 'synthetic')[0];
  const artwork = [{ graphicId: canvas.CanvasRootGraphic.GraphicContainer.Children[0].GraphicId, png: bytes,
    cutPath: `M 0 0 L ${width} 0 L ${width} ${height} L 0 ${height} Z` }];
  return [canvas, artwork];
}

test('Rust decoding preserves palette, packed samples, 16-bit, Adam7 and gamma rendering', () => {
  const cases = [];
  for (const type of [0, 2, 3, 4, 6]) {
    const depths = type === 0 ? [1, 2, 4, 8, 16] : type === 3 ? [1, 2, 4, 8] : [8, 16];
    for (const depth of depths) for (const interlace of [false, true]) cases.push(fixture(depth, type, interlace).bytes);
  }
  const gamma = Buffer.alloc(4); gamma.writeUInt32BE(45455);
  cases.push(fixture(8, 6, false, [chunk('gAMA', gamma)]).bytes);
  for (const [i, bytes] of cases.entries()) {
    const args = input(bytes), expected = reference(...args), actual = renderStickerPix(...args);
    assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data, `format pixels ${i}`);
    assert.deepEqual(actual.report, expected.report, `format report ${i}`);
    assert.deepEqual(actual.footprints, expected.footprints, `format footprints ${i}`);
  }
});

test('Rust decoder rejects malformed PNG chunks and compressed streams before rendering', () => {
  const { bytes, header, compressed, raw } = fixture();
  const renderer = createRenderer(4, 4);
  const config = { nativeWidth: 17, nativeHeight: 13, scaleX: 1, scaleY: 1,
    transform: [1, 0, 0, 1, 0, 0], border: 1, color: [255, 255, 255], fillRule: 1,
    cutPath: 'M 0 0 L 17 0 L 17 13 L 0 13 Z', x: 0, y: 0, rotation: false };
  try {
    for (let length = 0; length < bytes.length; length++) {
      assert.throws(() => renderer.add(config, bytes.subarray(0, length)), `truncation ${length}`);
    }
    const invalidFilter = Buffer.from(raw); invalidFilter[0] = 5;
    const idat = chunk('IDAT', compressed);
    const malformed = [
      png(header, []), png(header, [chunk('IDAT', Buffer.alloc(0))]),
      png(header, [chunk('IHDR', header), idat]),
      Buffer.concat([bytes.subarray(0, -12), chunk('IEND', Buffer.from([0]))]),
      Buffer.concat([bytes, Buffer.from([0])]),
      png(header, [chunk('ABCD', Buffer.alloc(0)), idat]),
      ...[raw.subarray(0, -1), Buffer.concat([raw, Buffer.from([0])]), invalidFilter]
        .map(data => png(header, [chunk('IDAT', deflateSync(data))])),
    ];
    for (const [i, corrupt] of malformed.entries()) assert.throws(() => renderer.add(config, corrupt), `structure ${i}`);
    for (let i = 0; i < compressed.length; i++) {
      const data = Buffer.from(compressed); data[i] ^= 1;
      const corrupt = png(header, [chunk('IDAT', data)]);
      try { PNG.sync.read(corrupt); } catch {
        assert.throws(() => renderer.add(config, corrupt), `deflate mutation ${i}`);
      }
    }
  } finally { renderer.dispose(); }
});

test('curve bounds use Bézier extrema rather than off-curve control points', () => {
  const args = input(fixture().bytes);
  args[1][0].cutPath = 'M 0 0 C 34 0 0 13 17 13 L 0 13 Z';
  const expected = reference(...args), actual = renderStickerPix(...args);
  assert(!expected.report.errors.some(e => e.includes('exceeds native artwork bounds')));
  assert.deepEqual(actual.report, expected.report);
});

test('invalid PNG errors precede invalid cut-path errors', () => {
  const bytes = Buffer.from(fixture().bytes); bytes[bytes.length - 1] ^= 1;
  const args = input(bytes); args[1][0].cutPath = 'invalid';
  let expected;
  try { reference(...args); } catch (error) { expected = error; }
  assert(expected);
  assert.throws(() => renderStickerPix(...args), { name: expected.name, message: expected.message });
});

test('Rust path parsing retains explicit contours, finite coordinates and validation errors', () => {
  const paths = ['', ' ', 'm0 0l1 1z', 'M0 0H17V13Z', 'L0 0Z', 'M0 0Z', 'M0 0L17 0',
    'M0 0M1 1L2 2Z', 'M0 0L17 13ZZ', 'M0 0L17 13 0 13Z', 'M0 0C1 2 3Z',
    'M0 0L1e999 2Z', 'M0 0L1e+ 2Z', 'M0 0LNaN 2Z',
    'M+0 -.0 L1.7e1 0L17 13L0 13Z', '\ufeffM0,0L17,0L17,13L0,13Z',
    'M.1.2L17 0L17 13L0 13Z'];
  for (const value of paths) {
    const args = input(fixture().bytes); args[1][0].cutPath = value;
    let expected, error;
    try { expected = reference(...args); } catch (e) { error = e; }
    if (error) assert.throws(() => renderStickerPix(...args), { name: error.name, message: error.message }, value);
    else {
      const actual = renderStickerPix(...args);
      assert.deepEqual(actual.report, expected.report, value);
      assert.deepEqual(actual.footprints, expected.footprints, value);
      assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data, value);
    }
  }
});

test('Rust PNG inspection matches visibility across depths, alpha rounding and layouts', async () => {
  const { inspectPng } = await import('../dist/renderer.js');
  for (const type of [0, 2, 3, 4, 6]) {
    const depths = type === 0 ? [1, 2, 4, 8, 16] : type === 3 ? [1, 2, 4, 8] : [8, 16];
    for (const depth of depths) for (const interlace of [false, true]) {
      const bytes = fixture(depth, type, interlace).bytes;
      const visible = PNG.sync.read(bytes).data.some((a, i) => i % 4 === 3 && a > 0);
      assert.equal(inspectPng(bytes), visible, `${type}/${depth}/${interlace}`);
    }
  }
  for (const depth of [8, 16]) for (const alpha of depth === 8 ? [0, 1, 63, 64, 255] : [0, 1, 128, 129, 255, 256, 65535]) {
    const { header, raw } = fixture(depth, 6);
    const channels = depth === 16 ? 8 : 4, row = 1 + 17 * channels;
    for (let y = 0; y < 13; y++) for (let x = 0; x < 17; x++) {
      const offset = y * row + 1 + x * channels;
      if (depth === 16) raw.writeUInt16BE(alpha, offset + 6);
      else raw[offset + 3] = alpha;
    }
    const bytes = png(header, [chunk('IDAT', deflateSync(raw))]);
    assert.equal(inspectPng(bytes), PNG.sync.read(bytes).data.some((a, i) => i % 4 === 3 && a > 0), `${depth}/${alpha}`);
    assert.throws(() => inspectPng(bytes.subarray(0, -1)));
  }
});
