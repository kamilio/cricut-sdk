import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readPng } from "./png.js";
import { inspectPng } from "./renderer.js";

const require = createRequire(import.meta.url);
type Bounds = { x: number; y: number; width: number; height: number };
type Region = Bounds & { pixels: number };
export type ExtractedSticker = {
  bounds: Bounds; pixelWidth: number; pixelHeight: number; pixels: number;
  parts: number; warnings: string[]; png: Uint8Array;
};
export type StickerExtraction = {
  width: number; height: number; background: string;
  warnings: string[]; images: ExtractedSticker[]; contactSheets: Uint8Array[];
};

// Scanline flood fill. Foreground uses eight neighbors to keep diagonal strokes
// together; background uses four so it cannot leak through a closed outline.
function flood(mask: Uint8Array, width: number, height: number, start: number,
  replacement: number, diagonal: boolean, labels?: Uint32Array, label = 0): Region {
  const pending = [start];
  let x0 = width, y0 = height, x1 = 0, y1 = 0, pixels = 0;
  while (pending.length) {
    const seed = pending.pop()!;
    if (mask[seed] !== 1) continue;
    const y = Math.floor(seed / width), row = y * width;
    let left = seed, right = seed + 1;
    while (left > row && mask[left - 1] === 1) left--;
    while (right < row + width && mask[right] === 1) right++;
    mask.fill(replacement, left, right); labels?.fill(label, left, right);
    pixels += right - left;
    x0 = Math.min(x0, left - row); x1 = Math.max(x1, right - row);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
    for (let adjacent = y - 1; adjacent <= y + 1; adjacent += 2) {
      if (adjacent < 0 || adjacent >= height) continue;
      let inRun = false;
      for (let x = Math.max(0, left - row - Number(diagonal)); x < Math.min(width, right - row + Number(diagonal)); x++) {
        const index = adjacent * width + x, matches = mask[index] === 1;
        if (matches && !inRun) pending.push(index);
        inRun = matches;
      }
    }
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0, pixels };
}

function distance(a: Bounds, b: Bounds) {
  const dx = Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width);
  const dy = Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height);
  return Math.hypot(dx, dy);
}
function union(a: Bounds, b: Bounds): Bounds {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y };
}

// The gallery is a numbered extraction review, not a cut proof. Keeping its
// thumbnails separate from the crop encoder preserves original artwork pixels.
const digits = ["111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001",
  "111100111001111", "111100111101111", "111001010010010", "111101111101111", "111101111001111"];
function gallery(count: number) {
  const width = Math.min(4, count) * 180, height = Math.ceil(count / 4) * 200;
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 ? 230 : 248;
    const offset = (y * width + x) * 4;
    data[offset] = data[offset + 1] = data[offset + 2] = value;
  }
  return { width, height, data };
}
function thumbnail(page: ReturnType<typeof gallery>, image: { width: number; height: number; data: Buffer }, index: number) {
  const column = index % 4, row = Math.floor((index % 16) / 4);
  const scale = Math.min(160 / image.width, 164 / image.height);
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const left = column * 180 + Math.floor((180 - width) / 2), top = row * 200 + 28 + Math.floor((164 - height) / 2);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const source = (Math.min(image.height - 1, Math.floor((y + .5) / scale)) * image.width +
      Math.min(image.width - 1, Math.floor((x + .5) / scale))) * 4;
    const target = ((top + y) * page.width + left + x) * 4, alpha = image.data[source + 3];
    for (let c = 0; c < 3; c++) page.data[target + c] = Math.round((image.data[source + c] * alpha + page.data[target + c] * (255 - alpha)) / 255);
  }
  const text = String(index + 1), origin = column * 180 + Math.floor((180 - text.length * 10) / 2);
  for (const [i, digit] of [...text].entries()) for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
    if (digits[Number(digit)][y * 3 + x] !== "1") continue;
    for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) {
      const offset = ((row * 200 + 7 + y * 3 + dy) * page.width + origin + i * 10 + x * 3 + dx) * 4;
      page.data[offset] = page.data[offset + 1] = page.data[offset + 2] = 25;
    }
  }
}

/** Separate PNG artwork conservatively. Never discard small components or
 * invent a split through connected artwork. Ambiguities remain review warnings. */
export function extractStickerArtwork(bytes: Uint8Array): StickerExtraction {
  inspectPng(bytes);
  const { width, height, depth, data } = readPng(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  assert(depth <= 8, "Automatic extraction requires an 8-bit PNG. Convert a copy explicitly first; 16-bit colors and faint alpha must not be silently reduced");
  const mask = new Uint8Array(width * height);
  let transparent = false;
  for (let i = 0; i < mask.length; i++) {
    mask[i] = Number(data[i * 4 + 3] > 0);
    transparent ||= data[i * 4 + 3] < 255;
  }
  const warnings: string[] = [];
  let background = "transparent";
  if (!transparent) {
    const edge = new Set<number>();
    for (let x = 0; x < width; x++) { edge.add(x); edge.add((height - 1) * width + x); }
    for (let y = 0; y < height; y++) { edge.add(y * width); edge.add(y * width + width - 1); }
    const counts = new Map<number, number>();
    const color = (i: number) => data[i * 4] * 65536 + data[i * 4 + 1] * 256 + data[i * 4 + 2];
    for (const i of edge) counts.set(color(i), (counts.get(color(i)) || 0) + 1);
    const rgb = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    const red = rgb >>> 16, green = (rgb >>> 8) & 255, blue = rgb & 255;
    const matches = (i: number) => Math.abs(data[i * 4] - red) <= 2 &&
      Math.abs(data[i * 4 + 1] - green) <= 2 && Math.abs(data[i * 4 + 2] - blue) <= 2;
    assert([...edge].filter(matches).length >= edge.size * .95,
      "Automatic extraction needs transparency or a uniform background around the image edges");
    for (let i = 0; i < mask.length; i++) mask[i] = Number(matches(i));
    for (const i of edge) if (mask[i] === 1) flood(mask, width, height, i, 2, false);
    for (let i = 0; i < mask.length; i++) mask[i] = Number(mask[i] !== 2);
    background = `#${rgb.toString(16).padStart(6, "0")}`;
    warnings.push(`Removed edge-connected ${background} background. Artwork of the same color connected to that background cannot be distinguished; review the extracted edges.`);
  }
  const labels = new Uint32Array(mask.length), regions: Region[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i] === 1) regions.push(flood(mask, width, height, i, 0, true, labels, regions.length + 1));
  assert(regions.length, "No separate artwork was found in the PNG");
  const largest = regions.reduce((n, r) => Math.max(n, r.pixels), 0);
  const anchors = regions.map((r, i) => ({ ...r, id: i + 1 })).filter(r => r.pixels >= Math.max(16, largest / 20));
  if (!anchors.length) anchors.push({ ...regions[0], id: 1 });
  const groups = anchors.map(r => ({ bounds: { ...r } as Bounds, pixels: r.pixels, parts: [r.id], warnings: [] as string[] }));
  const assigned = new Set(anchors.map(r => r.id));
  for (const [index, region] of regions.entries()) {
    if (assigned.has(index + 1)) continue;
    const nearby = anchors.map((r, i) => ({ index: i, distance: distance(region, r), limit: Math.max(r.width, r.height) * .15 }))
      .filter(r => r.distance <= r.limit).sort((a, b) => a.distance - b.distance);
    if (nearby.length && (nearby.length === 1 || nearby[1].distance > nearby[0].distance * 2 + 2)) {
      const group = groups[nearby[0].index];
      group.bounds = union(group.bounds, region); group.pixels += region.pixels; group.parts.push(index + 1);
      if (!group.warnings.length) group.warnings.push("Grouped nearby detached details; check that they belong to this sticker");
    } else {
      groups.push({ bounds: { ...region }, pixels: region.pixels, parts: [index + 1],
        warnings: [nearby.length ? "Detached detail is close to multiple designs; review its grouping" : "Small isolated detail may be intentional artwork or a speckle; it has been preserved"] });
    }
  }
  groups.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  const owners = new Uint32Array(regions.length + 1);
  groups.forEach((group, index) => group.parts.forEach(id => { owners[id] = index + 1; }));
  for (let a = 0; a < groups.length; a++) for (let b = a + 1; b < groups.length; b++) {
    if (groups[b].bounds.y >= groups[a].bounds.y + groups[a].bounds.height) break;
    const x = groups[a].bounds, y = groups[b].bounds;
    if (x.x < y.x + y.width && y.x < x.x + x.width && x.y < y.y + y.height && y.y < x.y + x.height) {
      for (const i of [a, b]) if (!groups[i].warnings.includes("Design bounds overlap; inspect for touching or interleaved artwork"))
        groups[i].warnings.push("Design bounds overlap; inspect for touching or interleaved artwork");
    }
  }
  const { PNG } = require("pngjs") as typeof import("pngjs");
  const images: ExtractedSticker[] = [], contactSheets: Uint8Array[] = [];
  let page = gallery(Math.min(16, groups.length));
  for (const [index, group] of groups.entries()) {
    const bounds = group.bounds;
    if (bounds.x === 0 || bounds.y === 0 || bounds.x + bounds.width === width || bounds.y + bounds.height === height)
      group.warnings.push("Artwork touches the source edge and may be clipped");
    // Erosion is used only to flag narrow joins, never to change the crop.
    const eroded = new Uint8Array(bounds.width * bounds.height), radius = Math.max(1, Math.min(4, Math.floor(Math.min(bounds.width, bounds.height) / 100)));
    let total = 0;
    for (let y = radius; y < bounds.height - radius; y++) for (let x = radius; x < bounds.width - radius; x++) {
      const i = (bounds.y + y) * width + bounds.x + x;
      if (owners[labels[i]] === index + 1 && owners[labels[i - radius]] === index + 1 &&
        owners[labels[i + radius]] === index + 1 && owners[labels[i - radius * width]] === index + 1 &&
        owners[labels[i + radius * width]] === index + 1) {
        eroded[y * bounds.width + x] = 1; total++;
      }
    }
    let largeParts = 0;
    for (let i = 0; i < eroded.length; i++) if (eroded[i] === 1) {
      if (flood(eroded, bounds.width, bounds.height, i, 0, true).pixels >= Math.max(4, total * .15)) largeParts++;
    }
    if (largeParts > 1) group.warnings.push("Narrow joins may connect touching designs; no automatic split was made");
    const crop = { width: bounds.width, height: bounds.height, data: Buffer.alloc(bounds.width * bounds.height * 4) };
    for (let y = 0; y < bounds.height; y++) for (let x = 0; x < bounds.width; x++) {
      const source = (bounds.y + y) * width + bounds.x + x;
      if (owners[labels[source]] === index + 1) {
        const target = (y * bounds.width + x) * 4, offset = source * 4;
        crop.data[target] = data[offset]; crop.data[target + 1] = data[offset + 1];
        crop.data[target + 2] = data[offset + 2]; crop.data[target + 3] = data[offset + 3];
      }
    }
    images.push({ bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      pixelWidth: crop.width, pixelHeight: crop.height, pixels: group.pixels, parts: group.parts.length,
      warnings: group.warnings, png: PNG.sync.write(crop as import("pngjs").PNG, { deflateLevel: 3 }) });
    if (index && index % 16 === 0) page = gallery(Math.min(16, groups.length - index));
    thumbnail(page, crop, index);
    if (index % 16 === 15 || index === groups.length - 1) contactSheets.push(PNG.sync.write(page as import("pngjs").PNG, { deflateLevel: 3 }));
  }
  return { width, height, background, warnings, images, contactSheets };
}
