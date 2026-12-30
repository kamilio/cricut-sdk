import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomInt } from "node:crypto";
import type { NativeRecord } from "./types.js";

function base64(value: unknown): Buffer {
  assert(typeof value === "string" && value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), "Invalid encoded Cricut path data");
  const bytes = Buffer.from(value, "base64");
  assert(bytes.toString("base64") === value, "Invalid encoded Cricut path data");
  return bytes;
}

function encrypt(bytes: Buffer, material: Buffer): Buffer {
  const padded = Buffer.alloc(Math.ceil(bytes.length / 16) * 16);
  bytes.copy(padded);
  const cipher = createCipheriv("aes-256-cbc", material.subarray(16, 48), material.subarray(0, 16)).setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

function decrypt(bytes: Buffer, material: Buffer): Buffer {
  assert(material.length >= 48 && bytes.length > 0 && bytes.length % 16 === 0, "Invalid encrypted Cricut path frame");
  const cipher = createDecipheriv("aes-256-cbc", material.subarray(16, 48), material.subarray(0, 16)).setAutoPadding(false);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}

/** Interoperable with Design Space 10.16.114. No desktop process or platform dependencies.
 * The native envelope contains random prefix bytes, a wrapped IV/key, then zero-padded
 * AES-256-CBC path text or JSON. settings10 is the account's base64 IV (16 bytes) and key (32 bytes).
 * Reference fixtures were produced by the original helper, independently of this codec.
 */
export function processCutPaths(paths: string[], settings: NativeRecord, operation: "encrypt" | "parse"): string[] {
  assert(operation === "encrypt" || operation === "parse", "Path operation must be encrypt or parse");
  assert(Array.isArray(paths) && paths.length > 0 && paths.every(path => typeof path === "string" && path.trim()), "Supply nonempty path strings");
  const material = base64(settings.settings10);
  assert(material.length === 48, "Unsupported Cricut path key format");
  return paths.map(path => {
    if (operation === "encrypt") {
      const filler = randomBytes(randomInt(17, 48));
      const wrapped = encrypt(material, material);
      const payload = encrypt(Buffer.from(JSON.stringify(["{I:0,U:0}", path])), material);
      return Buffer.concat([Buffer.from([filler.length - 14, wrapped.length]), filler, wrapped, payload]).toString("base64");
    }
    const frame = base64(path);
    assert(frame.length >= 2, "Truncated Cricut path frame");
    const offset = frame[0] + 16, keyLength = frame[1];
    assert(offset >= 19 && keyLength >= 48 && keyLength % 16 === 0 && offset + keyLength < frame.length,
      "Invalid encrypted Cricut path frame");
    const key = decrypt(frame.subarray(offset, offset + keyLength), material);
    const plaintext = decrypt(frame.subarray(offset + keyLength), key);
    let end = plaintext.length;
    while (end > 0 && plaintext[end - 1] === 0) end--;
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(plaintext.subarray(0, end)); }
    catch { throw new Error("Cannot decode Cricut path with these account settings"); }
    // Uploaded images also use raw SVG path payloads with a separately generated
    // wrapped key. The reference helper returns these unchanged, without JSON metadata.
    if (/^\s*[Mm]/.test(text) && /^[\sMLCQHVSTAZmlcqhvstaz0-9eE.,+\-]+$/.test(text)) return text;
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new Error("Cannot decode Cricut path with these account settings"); }
    assert(Array.isArray(parsed) && parsed.length > 1 && typeof parsed[0] === "string" &&
      parsed.slice(1).every(part => typeof part === "string" || (typeof part === "number" && Number.isFinite(part))), "Malformed decoded Cricut path");
    return parsed.slice(1).join(" ");
  });
}
