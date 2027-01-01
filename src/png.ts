import { crc32, inflateSync } from "node:zlib";
import { createRequire } from "node:module";
import type { PNGWithMetadata } from "pngjs";

const require = createRequire(import.meta.url);
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Keep other formats and ancillary metadata on PNGjs's existing decode path.
function validateRgbaPng(bytes: Buffer) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) ||
    bytes.readUInt32BE(12) !== 0x49484452 || bytes[24] !== 8 || bytes[25] !== 6 ||
    bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) return;
  if (bytes.readUInt32BE(8) !== 13) throw new Error("Invalid PNG IHDR length");

  const idats: Buffer[] = [];
  let offset = 8, ended = false;
  while (offset < bytes.length) {
    if (bytes.length - offset < 12) throw new Error("Truncated PNG chunk");
    const length = bytes.readUInt32BE(offset), end = offset + length + 12;
    const type = bytes.readUInt32BE(offset + 4);
    if (end > bytes.length) throw new Error("Truncated PNG chunk data");
    if (offset !== 8 && type === 0x49484452) throw new Error("Duplicate PNG IHDR");
    if (type !== 0x49484452 && type !== 0x49444154 && type !== 0x49454e44) return;
    const fileCrc = bytes.readInt32BE(end - 4), calculatedCrc = crc32(bytes.subarray(offset + 4, end - 4)) | 0;
    if (calculatedCrc !== fileCrc) {
      // PNGjs reports unread bytes first when a CRC failure stops its parser.
      throw new Error(end < bytes.length ? "unrecognised content at end of stream" :
        `Crc error - ${fileCrc} - ${calculatedCrc}`);
    }
    if (type === 0x49444154) idats.push(bytes.subarray(offset + 8, end - 4)); // IDAT
    if (type === 0x49454e44) { // IEND
      if (length !== 0 || !idats.length || end !== bytes.length) throw new Error("Invalid PNG IEND");
      ended = true;
    }
    offset = end;
  }
  if (!ended) throw new Error("Missing PNG IEND");

  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const stride = width * 4 + 1, expected = stride * height;
  if (!width || !height || !Number.isSafeInteger(expected)) throw new Error("Invalid PNG dimensions");
  // The native decoder can accept damaged zlib endings. Validate the complete
  // stream first, without PNGjs's JavaScript unfiltering and pixel copies.
  const raw = inflateSync(Buffer.concat(idats), { chunkSize: Math.max(64, expected), maxOutputLength: expected });
  if (raw.length !== expected) throw new Error("Invalid PNG scanline length");
  for (let i = 0; i < raw.length; i += stride) {
    if (raw[i] > 4) throw new Error("Invalid PNG filter");
  }
  return { width, height };
}

export function readPng(bytes: Buffer): Pick<PNGWithMetadata, "width" | "height" | "depth" | "data"> {
  // Validation's scanline buffer can be collected before native decode.
  const size = validateRgbaPng(bytes);
  if (!size) return (require("pngjs") as typeof import("pngjs")).PNG.sync.read(bytes);
  let data: Buffer;
  try {
    const { Transformer } = require("@napi-rs/image") as typeof import("@napi-rs/image");
    data = Transformer.once(bytes).rawPixelsSync();
  }
  catch {
    // The native decoder has an allocation limit. Keep PNGjs's supported sizes
    // after strict validation, without exposing that limit to callers.
    return (require("pngjs") as typeof import("pngjs")).PNG.sync.read(bytes);
  }
  if (data.length !== size.width * size.height * 4) throw new Error("Invalid decoded pixel length");
  return { ...size, depth: 8, data };
}
