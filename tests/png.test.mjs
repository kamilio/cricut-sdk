import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Transformer } from '@napi-rs/image';
import { PNG } from 'pngjs';
import { readPng } from '../dist/png.js';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
function png(header, chunks) {
  return Buffer.concat([signature, chunk('IHDR', header), ...chunks, chunk('IEND', Buffer.alloc(0))]);
}
function samePixels(bytes) {
  const actual = readPng(bytes), expected = PNG.sync.read(bytes);
  for (const key of ['width', 'height', 'depth', 'data']) assert.deepEqual(actual[key], expected[key], key);
}

// Generate small PNGs directly so fallback coverage includes palettes, packed
// samples and Adam7, which PNGjs's encoder cannot produce.
function fixture(depth = 8, colorType = 6, interlace = false, extras = []) {
  const width = 17, height = 13, bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = colorType;
  header[12] = Number(interlace);
  const passes = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const rows = [], max = 2 ** depth - 1;
  for (const [x0, y0, dx, dy] of passes) for (let y = y0; y < height; y += dy) {
    const values = [];
    for (let x = x0; x < width; x += dx) for (let c = 0; c < bpp; c++) {
      values.push((x * 311 + y * 197 + c * 67) & (colorType === 3 ? Math.min(max, 15) : max));
    }
    const row = Buffer.alloc(1 + Math.ceil(values.length * depth / 8));
    values.forEach((value, i) => {
      if (depth === 16) row.writeUInt16BE(value, 1 + i * 2);
      else if (depth === 8) row[1 + i] = value;
      else row[1 + Math.floor(i * depth / 8)] |= value << (8 - depth - i * depth % 8);
    });
    rows.push(row);
  }
  const chunks = [];
  if (colorType === 3) {
    const palette = Buffer.alloc(Math.min(max + 1, 16) * 3);
    for (let i = 0; i < palette.length; i++) palette[i] = i * 27;
    chunks.push(chunk('PLTE', palette), chunk('tRNS', Buffer.from([0, 127])));
  }
  const raw = Buffer.concat(rows), compressed = deflateSync(raw);
  return { header, raw, compressed, bytes: png(header, [...chunks, ...extras, chunk('IDAT', compressed)]) };
}

test('RGBA8 preserves every channel and alpha sample for all PNG filters and byte offsets', () => {
  const image = new PNG({ width: 19, height: 17 });
  for (let i = 0; i < image.data.length; i++) image.data[i] = (i * 73 + Math.floor(i / 4)) & 255;
  const alphas = [0, 1, 127, 128, 254, 255];
  for (let i = 0; i < image.data.length / 4; i++) image.data[i * 4 + 3] = alphas[i % alphas.length];
  for (let filterType = 0; filterType <= 4; filterType++) {
    const bytes = PNG.sync.write(image, { filterType });
    samePixels(bytes);
    assert.deepEqual(readPng(bytes).data, image.data);
    const padded = Buffer.concat([Buffer.from('prefix'), bytes, Buffer.from('suffix')]);
    samePixels(padded.subarray(6, 6 + bytes.length));
  }
});

test('other depths, color types, Adam7 and gamma retain the complete PNGjs result', () => {
  for (const colorType of [0, 2, 3, 4, 6]) {
    const depths = colorType === 0 ? [1, 2, 4, 8, 16] : colorType === 3 ? [1, 2, 4, 8] : [8, 16];
    for (const depth of depths) for (const interlace of [false, true]) {
      if (depth === 8 && colorType === 6 && !interlace) continue;
      const { bytes } = fixture(depth, colorType, interlace);
      assert.deepEqual(readPng(bytes), PNG.sync.read(bytes));
    }
  }
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(45455);
  const { bytes } = fixture(8, 6, false, [chunk('gAMA', gamma)]);
  assert.deepEqual(readPng(bytes), PNG.sync.read(bytes));
  assert.equal(readPng(bytes).gamma, .45455);
});

test('split and empty IDAT chunks decode exactly', () => {
  const { header, compressed } = fixture();
  samePixels(png(header, [chunk('IDAT', Buffer.alloc(0)), chunk('IDAT', compressed.subarray(0, 7)),
    chunk('IDAT', compressed.subarray(7))]));
});

test('CRC errors retain PNGjs error names and signed checksum values', () => {
  const { bytes } = fixture();
  for (const offset of [16, 41, bytes.length - 1]) {
    const corrupt = Buffer.from(bytes);
    corrupt[offset] ^= 1;
    let expected;
    try { PNG.sync.read(corrupt); } catch (error) { expected = error; }
    assert(expected);
    assert.throws(() => readPng(corrupt), { name: expected.name, message: expected.message });
  }
});

test('truncated files and malformed canonical chunk structures fail closed', () => {
  const { bytes, header, compressed } = fixture();
  for (let length = 0; length < bytes.length; length++) assert.throws(() => readPng(bytes.subarray(0, length)));
  const idat = chunk('IDAT', compressed);
  for (const corrupt of [
    png(header, []),
    png(header, [chunk('IDAT', Buffer.alloc(0))]),
    png(header, [chunk('IHDR', header), idat]),
    png(Buffer.concat([header, Buffer.from([0])]), [idat]),
    Buffer.concat([bytes.subarray(0, -12), chunk('IEND', Buffer.from([0]))]),
    Buffer.concat([bytes, Buffer.from([0])]),
    png(header, [chunk('ABCD', Buffer.alloc(0)), idat]),
  ]) assert.throws(() => readPng(corrupt));
});

test('strict inflate rejects short or extra scanlines, bad filters and Adler corruption with valid chunk CRCs', () => {
  const { header, raw } = fixture();
  const invalidFilter = Buffer.from(raw);
  invalidFilter[0] = 5;
  for (const corrupt of [raw.subarray(0, -1), Buffer.concat([raw, Buffer.from([0])]), invalidFilter]) {
    assert.throws(() => readPng(png(header, [chunk('IDAT', deflateSync(corrupt))])));
  }
  // A complete 5x4 RGBA PNG with valid chunk CRCs. Native decoding alone accepts
  // this damaged compressed stream, including its incorrect Adler checksum.
  const adler = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAYAAABGM/VAAAAAXElEQVR4nGNicG47aV61lyFv4xfzpS+08+7IJy1lOnr06NFjR44dOXz4+PEjx04cOnnw4EmI4IlDR06f3n/8wLED504ePLgTLHjoyKkj+4+f3n3l1IFsOw/evAgAYBY3p06lu4gAAAAASUVORK5CYII=', 'base64');
  assert.throws(() => PNG.sync.read(adler));
  assert.throws(() => readPng(adler), /incorrect data check/);
});

test('IDAT byte mutations with recomputed chunk CRCs never weaken PNGjs rejection', () => {
  const { header, compressed } = fixture();
  for (let i = 0; i < compressed.length; i++) {
    const data = Buffer.from(compressed);
    data[i] ^= 1;
    const corrupt = png(header, [chunk('IDAT', data)]);
    let expected;
    try { expected = PNG.sync.read(corrupt); }
    catch { assert.throws(() => readPng(corrupt)); continue; }
    let actual;
    try { actual = readPng(corrupt); } catch { continue; }
    assert.deepEqual(actual.data, expected.data);
  }
});

test('native allocation limits fall back to PNGjs only after strict validation', t => {
  const native = t.mock.method(Transformer.prototype, 'rawPixelsSync', () => {
    throw new Error('Decode image failed Memory limit exceeded');
  });
  const { bytes } = fixture();
  samePixels(bytes);
  assert.equal(native.mock.callCount(), 1);
  assert.throws(() => readPng(bytes.subarray(0, -1)));
  assert.equal(native.mock.callCount(), 1);
});
