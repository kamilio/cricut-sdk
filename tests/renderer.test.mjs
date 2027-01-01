import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import { deflateSync } from 'node:zlib';
import { createRenderer, compiled } from '../dist/renderer.js';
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

test('indexed borders preserve black, white and guide-colored fills through rotation', () => {
  for (const color of ['#000000', '#FFFFFF', '#DA007A']) for (const rotate of [false, true]) {
    const [canvas, artwork] = input(fixture().bytes);
    const sticker = canvas.CanvasRootGraphic.GraphicContainer.Children[0];
    sticker.GraphicContainer.StickerizedGraphic.Border.Color = color;
    sticker.Transform.F += .123;
    if (rotate) sticker.Transform = { A: 0, B: 1, C: -1, D: 0, E: sticker.Transform.E + .3 * 72, F: sticker.Transform.F };
    const expected = reference(canvas, artwork), actual = renderStickerPix(canvas, artwork);
    assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data, `${color}/${rotate}`);
    assert.deepEqual(actual.report, expected.report);
    assert.deepEqual(actual.footprints, expected.footprints);
  }
});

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

test('RGBA filter blocks preserve flat predictors, byte wraparound and short row tails', () => {
  for (const width of [1, 2, 3, 4, 5, 7, 15, 16, 17, 31, 32, 33]) for (const filterType of [1, 2, 4]) {
    const image = new PNG({ width, height: 5 });
    for (let y = 0; y < image.height; y++) for (let x = 0; x < width; x++) {
      const pixel = y % 3 === 0 ? [37, 81, 213, 255] : y === 2 ? [213, 81, 37, 0] :
        [(x * 131 + y * 197) & 255, (x * 97 + y * 63) & 255, (x * 53 + y * 149) & 255, [0, 1, 127, 255][(x + y) % 4]];
      image.data.set(pixel, (y * width + x) * 4);
    }
    const args = input(PNG.sync.write(image, { filterType }));
    const expected = reference(...args), actual = renderStickerPix(...args);
    assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data, `${width}/${filterType}`);
    assert.deepEqual(actual.report, expected.report);
    assert.deepEqual(actual.footprints, expected.footprints);
  }
});

test('Paeth predictor preserves neighboring-byte ties and signed thresholds', () => {
  const cases = [];
  for (const a of [0, 1, 2, 31, 127, 128, 254, 255]) {
    for (const b of [0, 1, 2, 31, 127, 128, 254, 255]) {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      const boundaries = [Math.floor((2 * lo + hi) / 3), Math.floor((lo + 2 * hi) / 3)];
      for (const c of new Set([0, 255, ...boundaries.flatMap(v => [v - 1, v, v + 1])])) {
        if (c >= 0 && c <= 255) cases.push([a, b, c]);
      }
    }
  }
  const image = new PNG({ width: 64, height: Math.ceil(cases.length / 32) * 2 });
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  for (const [i, [a, b, c]] of cases.entries()) {
    const x = (i % 32) * 2, y = Math.floor(i / 32) * 2;
    for (const [dx, dy, value] of [[0, 0, c], [1, 0, b], [0, 1, a], [1, 1, 73]]) {
      image.data.set([value, (value + 85) & 255, (value + 171) & 255, 255], ((y + dy) * image.width + x + dx) * 4);
    }
  }
  const args = input(PNG.sync.write(image, { filterType: 4 }));
  const expected = reference(...args), actual = renderStickerPix(...args);
  assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data);
  assert.deepEqual(actual.report, expected.report);
  assert.deepEqual(actual.footprints, expected.footprints);
});

test('Rust decoder rejects malformed PNG chunks and compressed streams before rendering', () => {
  const { bytes, header, compressed, raw } = fixture();
  const renderer = createRenderer(100, 100);
  const config = { nativeWidth: 17, nativeHeight: 13, scaleX: 1, scaleY: 1,
    transform: [1, 0, 0, 1, 20, 20], border: 1, color: [255, 255, 255], fillRule: 1,
    cutPath: 'M 0 0 L 17 0 L 17 13 L 0 13 Z', x: 0, y: 0, rotation: false };
  try {
    assert.doesNotThrow(() => renderer.add(config, bytes), 'valid PNG control must render successfully');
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

test('PNG inspection rejects bytes and complete images following IEND', async () => {
  const { inspectPng } = await import('../dist/renderer.js');
  for (const type of [0, 2, 3, 4, 6]) {
    const bytes = fixture(8, type).bytes;
    assert.equal(typeof inspectPng(bytes), 'boolean');
    for (const tail of [Buffer.from([0]), bytes, chunk('IEND', Buffer.alloc(0))]) {
      assert.throws(() => inspectPng(Buffer.concat([bytes, tail])), /PNG/);
    }
  }
});

test('strict scanline length and checksum checks cover normalized and interlaced formats', async () => {
  const { inspectPng } = await import('../dist/renderer.js');
  for (const type of [0, 2, 3, 4, 6]) for (const interlace of [false, true]) {
    const { bytes, raw } = fixture(8, type, interlace);
    const replaceData = data => {
      const parts = [bytes.subarray(0, 8)];
      for (let offset = 8; offset < bytes.length;) {
        const length = bytes.readUInt32BE(offset), end = offset + length + 12;
        parts.push(bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT'
          ? chunk('IDAT', data) : bytes.subarray(offset, end));
        offset = end;
      }
      return Buffer.concat(parts);
    };
    const badChecksum = deflateSync(raw); badChecksum[badChecksum.length - 1] ^= 1;
    for (const data of [deflateSync(raw.subarray(0, -1)), deflateSync(Buffer.concat([raw, Buffer.from([0])])), badChecksum]) {
      assert.throws(() => inspectPng(replaceData(data)), `${type}/${interlace}`);
    }
  }
});

test('animated PNGs retain their default first-frame rendering', () => {
  const { bytes, header, compressed } = fixture();
  const animation = Buffer.alloc(8); animation.writeUInt32BE(2);
  const control = sequence => {
    const data = Buffer.alloc(26); data.writeUInt32BE(sequence);
    data.writeUInt32BE(17, 4); data.writeUInt32BE(13, 8);
    data.writeUInt16BE(1, 20); data.writeUInt16BE(10, 22);
    return chunk('fcTL', data);
  };
  const frame = Buffer.alloc(compressed.length + 4); frame.writeUInt32BE(2); compressed.copy(frame, 4);
  const animated = png(header, [chunk('acTL', animation), control(0), chunk('IDAT', compressed), control(1), chunk('fdAT', frame)]);
  const args = input(bytes), expected = renderStickerPix(...args);
  args[1][0].png = animated;
  const actual = renderStickerPix(...args);
  assert.deepEqual(PNG.sync.read(actual.png).data, PNG.sync.read(expected.png).data);
  assert.deepEqual(actual.report, expected.report);
  assert.deepEqual(actual.footprints, expected.footprints);
});

test('border tiles clip to the target instead of writing across rows', () => {
  const bytes = fixture().bytes, renderer = createRenderer(4, 4);
  const config = { nativeWidth: 17, nativeHeight: 13, scaleX: 1, scaleY: 1,
    transform: [1, 0, 0, 1, 0, 0], border: 1, color: [255, 255, 255], fillRule: 1,
    cutPath: 'M 0 0 L 17 0 L 17 13 L 0 13 Z', x: 0, y: 0, rotation: false };
  try {
    assert.doesNotThrow(() => renderer.add(config, bytes));
    const result = PNG.sync.read(renderer.finish());
    assert.equal(result.width, 17); assert.equal(result.height, 17);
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


test('artwork overlap does not allocate a second full source mask', () => {
  const image = new PNG({ width: 4, height: 4 });
  image.data.fill(255);
  const bytes = PNG.sync.write(image);
  const config = Buffer.from(JSON.stringify({ nativeWidth: 1000, nativeHeight: 1000, scaleX: .02, scaleY: .02,
    transform: [1, 0, 0, 1, 2, 2], border: 1, color: [255, 255, 255], fillRule: 1,
    cutPath: 'M0 0L1000 0L1000 1000L0 1000Z', x: 0, y: 0, rotation: false }));
  const wasm = new WebAssembly.Instance(compiled).exports;
  const png = wasm.alloc(bytes.length), json = wasm.alloc(config.length), state = wasm.create(30, 30);
  try {
    assert(png && json && state);
    new Uint8Array(wasm.memory.buffer, png, bytes.length).set(bytes);
    new Uint8Array(wasm.memory.buffer, json, config.length).set(config);
    const before = wasm.memory.buffer.byteLength;
    assert.equal(wasm.add(state, json, config.length, png, bytes.length), 1);
    const check = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer,
      wasm.response_ptr(state), wasm.response_len(state))));
    assert.equal(check.artworkPathOverlap, 1);
    assert.equal(check.borderComponents, 1);
    assert(wasm.memory.buffer.byteLength - before < 1.5 * 1024 * 1024,
      'overlap should retain the cut mask without allocating another 1000 by 1000 bitmap');
  } finally {
    if (state) wasm.destroy(state);
    if (png) wasm.free(png, bytes.length);
    if (json) wasm.free(json, config.length);
  }
});

test('border composition keeps palette indices instead of a full RGBA copy', () => {
  const image = new PNG({ width: 4, height: 4 }); image.data.fill(255);
  const bytes = PNG.sync.write(image);
  const config = Buffer.from(JSON.stringify({ nativeWidth: 4, nativeHeight: 4, scaleX: 60, scaleY: 60,
    transform: [1, 0, 0, 1, 2, 2], border: 1, color: [89, 201, 6], fillRule: 1,
    cutPath: 'M0 0L4 0L4 4L0 4Z', x: 0, y: 0, rotation: false }));
  const wasm = new WebAssembly.Instance(compiled).exports;
  const png = wasm.alloc(bytes.length), json = wasm.alloc(config.length), state = wasm.create(30, 30);
  try {
    assert(png && json && state);
    new Uint8Array(wasm.memory.buffer, png, bytes.length).set(bytes);
    new Uint8Array(wasm.memory.buffer, json, config.length).set(config);
    const before = wasm.memory.buffer.byteLength;
    assert.equal(wasm.add(state, json, config.length, png, bytes.length), 1);
    const width = wasm.footprint_width(state, 0), height = wasm.footprint_height(state, 0);
    assert(width > 1000 && height > 1000);
    assert(new Uint8Array(wasm.memory.buffer, wasm.footprint_ptr(state, 0), wasm.footprint_len(state, 0)).every(v => v === 0 || v === 1),
      'guide indices must not mutate binary collision footprints');
    assert(wasm.memory.buffer.byteLength - before < 4 * 1024 * 1024,
      'a million-pixel border must not allocate a four-megabyte RGBA intermediate');
  } finally {
    if (state) wasm.destroy(state);
    if (png) wasm.free(png, bytes.length);
    if (json) wasm.free(json, config.length);
  }
});
