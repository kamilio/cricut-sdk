import { crc32, deflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
export function png(header, chunks) {
  return Buffer.concat([signature, chunk('IHDR', header), ...chunks, chunk('IEND', Buffer.alloc(0))]);
}
// Generate small PNGs directly so fallback coverage includes palettes, packed
// samples and Adam7, which PNGjs's encoder cannot produce.
export function fixture(depth = 8, colorType = 6, interlace = false, extras = []) {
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
