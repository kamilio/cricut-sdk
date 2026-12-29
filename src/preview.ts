import assert from "node:assert/strict";
import { Resvg } from "@resvg/resvg-js";
import { PNG } from "pngjs";
import { isDeepStrictEqual } from "node:util";
import { validateStickerPix, STICKERPIX } from "./stickerpix.js";
import type { Canvas, Graphic, NativeLayer, NativeRecord } from "./types.js";

export type StickerPixArtwork = {
  graphicId: string; png: Uint8Array; cutPath: string;
  cachedBorderPath?: string; cachedPrintPath?: string;
};

export function stickerImageLayer(sticker: Graphic): NativeLayer {
  const layers: NativeLayer[] = [];
  const visit = (g: Graphic) => {
    if (g.LayerGraphic) layers.push(g.LayerGraphic);
    for (const child of g.GraphicContainer?.Children || []) visit(child);
  };
  visit(sticker);
  assert(layers.length === 1, "Expected one sticker bitmap layer");
  return layers[0];
}

export function stickerCacheLayers(g: Graphic, layer: NativeLayer) {
  const cache = (g.GraphicContainer!.StickerizedGraphic as NativeRecord).Cache as { Layers?: Graphic[] } | undefined;
  if (!cache?.Layers?.length) return undefined;
  const border = cache.Layers.find(c => c.LayerGraphic?.LayerOutputType === 32);
  const print = cache.Layers.find(c => c.LayerGraphic?.LayerOutputType === 34);
  assert(cache.Layers.length === 2 && border && print, `${g.DisplayName}: unsupported sticker cache`);
  const t = border.Transform;
  assert(t?.A === 1 && t.D === 1 && !t.B && !t.C && !t.E && !t.F && border.Visible !== false && print.Visible !== false &&
    !border.MirrorHorizontal && !border.MirrorVertical && !print.MirrorHorizontal && !print.MirrorVertical,
    `${g.DisplayName}: unsupported cached border transform`);
  assert(isDeepStrictEqual(print.Transform, g.GraphicContainer!.Children![0].Transform) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerFill, layer.LayerFill) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerNativeSize, layer.LayerNativeSize) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerContourDetails, layer.LayerContourDetails), `${g.DisplayName}: stale cached print artwork`);
  return { border, print };
}

function svg(width: number, height: number, viewbox: string, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewbox}">${body}</svg>`;
}
function bitmap(png: Uint8Array, width: number, height: number, x = 0, y = 0): string {
  return `<image x="${x}" y="${y}" width="${width}" height="${height}" preserveAspectRatio="none" href="data:image/png;base64,${Buffer.from(png).toString("base64")}"/>`;
}
function path(value: string, fillRule: string): string {
  assert(typeof value === "string" && value.length < 10_000_000 && /^[\sMLCQHVSTAZmlcqhvstaz0-9eE.,+\-]+$/.test(value), "Invalid decoded SVG cut path");
  return `<path d="${value}" fill="black" fill-rule="${fillRule}"/>`;
}
function raster(source: string) { return new Resvg(source, { font: { loadSystemFonts: false } }).render(); }
function boundsWithin(source: string, x: number, y: number, width: number, height: number, tolerance: number): boolean {
  const b = new Resvg(source, { font: { loadSystemFonts: false } }).getBBox();
  return !!b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0 &&
    b.x >= x - tolerance && b.y >= y - tolerance &&
    b.x + b.width <= x + width + tolerance && b.y + b.height <= y + height + tolerance;
}
function mask(pixels: Uint8Array, threshold = 128): Uint8Array {
  return Uint8Array.from({ length: pixels.length / 4 }, (_, i) => Number(pixels[i * 4 + 3] >= threshold));
}
function agreement(a: Uint8Array, b: Uint8Array): number {
  let intersection = 0, union = 0;
  for (let i = 0; i < a.length; i++) { intersection += a[i] && b[i] ? 1 : 0; union += a[i] || b[i] ? 1 : 0; }
  return union ? intersection / union : 0;
}

// Flood only exterior transparent pixels. StickerPix kiss-cut mode has no interior cuts.
function fillHoles(data: Uint8Array, width: number, height: number): void {
  const seen = new Uint8Array(data.length), queue = new Uint32Array(data.length);
  let tail = 0;
  const add = (i: number) => { if (!data[i] && !seen[i]) { seen[i] = 1; queue[tail++] = i; } };
  for (let x = 0; x < width; x++) { add(x); add((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { add(y * width); add(y * width + width - 1); }
  for (let head = 0; head < tail; head++) {
    const i = queue[head], x = i % width;
    if (x) add(i - 1); if (x + 1 < width) add(i + 1);
    if (i >= width) add(i - width); if (i + width < data.length) add(i + width);
  }
  for (let i = 0; i < data.length; i++) if (!seen[i]) data[i] = 1;
}
function components(data: Uint8Array, width: number): number {
  const seen = new Uint8Array(data.length), queue = new Uint32Array(data.length);
  let count = 0;
  for (let start = 0; start < data.length; start++) {
    if (!data[start] || seen[start]) continue;
    count++; let tail = 1; queue[0] = start; seen[start] = 1;
    const add = (i: number) => { if (data[i] && !seen[i]) { seen[i] = 1; queue[tail++] = i; } };
    for (let head = 0; head < tail; head++) {
      const i = queue[head], x = i % width;
      if (x) add(i - 1); if (x + 1 < width) add(i + 1);
      if (i >= width) add(i - width); if (i + width < data.length) add(i + width);
    }
  }
  return count;
}

/** Raster layout proof at 300 DPI, not a calibrated JPEG/PLT device job.
 * Compare current artwork to its native path and any stored border cache. */
export function renderStickerPix(canvas: Canvas, artwork: StickerPixArtwork[]) {
  const geometry = validateStickerPix(canvas);
  assert(geometry.ok, geometry.errors.join("; "));
  const errors: string[] = [], warnings = [...geometry.warnings];
  const checks: { graphicId: string; name: string; artworkPathOverlap: number; borderComponents: number;
    cachedBorderOverlap: number | null }[] = [];
  const groups = canvas.CanvasRootGraphic!.GraphicContainer!.Children!;
  assert(artwork.length === groups.length && new Set(artwork.map(a => a.graphicId)).size === artwork.length,
    "Supply exactly one artwork entry for each sticker graphic ID");
  const body: string[] = [];
  for (const [index, g] of groups.entries()) {
    const p = geometry.stickers[index], name = p.name;
    const input = artwork.find(a => a.graphicId === g.GraphicId);
    assert(input, `${name}: missing artwork`);
    const layer = stickerImageLayer(g), fill = layer.LayerFill!.FillBitmap!;
    if (stickerCacheLayers(g, layer)) assert(input.cachedBorderPath !== undefined && input.cachedPrintPath !== undefined,
      `${name}: supply both decoded cache paths to verify the stored outline`);
    const contour = layer.LayerContourDetails;
    if (contour?.ContourCount) {
      const flags = contour.ContourActiveFlags as number[];
      assert(Array.isArray(flags), `${name}: missing contour visibility flags`);
      const active = flags.reduce((count, bits) => {
        for (let n = bits >>> 0; n; n &= n - 1) count++;
        return count;
      }, 0);
      assert(!contour.ContourOpenCount && active === contour.ContourCount, `${name}: open or hidden contours are unsupported`);
    }
    const adjustment = fill.FillBitmapAdjustment;
    assert((!adjustment || (adjustment.A === 1 && adjustment.D === 1 && !adjustment.B && !adjustment.C && !adjustment.E && !adjustment.F)) &&
      !fill.FillBitmapMirrorHorizontal && !fill.FillBitmapMirrorVertical && !fill.BitmapAdjustments,
      `${name}: preview does not support adjusted bitmap fills`);
    const size = layer.LayerNativeSize!, mapping = fill.FillBitmapToLayerNativeSize;
    assert(!mapping || (mapping.Width === size.Width && mapping.Height === size.Height), `${name}: unsupported bitmap size mapping`);
    const png = Buffer.from(input.png);
    assert(png.length >= 24 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      png.readUInt32BE(16) * png.readUInt32BE(20) <= 40_000_000, `${name}: expected a PNG up to 40 megapixels`);
    // Decode once to reject truncated/corrupt images before the renderer can omit them.
    PNG.sync.read(png);
    const rule = layer.LayerFill!.FillRule === 1 ? "nonzero" : "evenodd";
    const sourcePath = path(input.cutPath, rule);
    const resolution = Math.min(1, 1600 / Math.max(size.Width!, size.Height!));
    const width = Math.ceil(size.Width! * resolution), height = Math.ceil(size.Height! * resolution);
    const viewbox = `0 0 ${size.Width} ${size.Height}`;
    // Cricut uploads can retain a 2-pixel tracing origin while NativeSize stores
    // only the contour extent. Allow that observed offset plus float rounding.
    const sourceTolerance = 2 * Math.max(1, size.Width! / png.readUInt32BE(16), size.Height! / png.readUInt32BE(20)) + .01;
    if (!boundsWithin(svg(width, height, viewbox, sourcePath), 0, 0, size.Width!, size.Height!, sourceTolerance)) {
      errors.push(`${name}: cut path exceeds native artwork bounds`);
    }
    // Cricut traces translucent artwork too, not only pixels above 50% opacity.
    const printed = mask(raster(svg(width, height, viewbox, bitmap(png, size.Width!, size.Height!))).pixels, 1);
    const cut = mask(raster(svg(width, height, viewbox, sourcePath)).pixels);
    const artworkPathOverlap = agreement(printed, cut);
    if (artworkPathOverlap < .97) errors.push(`${name}: artwork and native cut path overlap ${(100 * artworkPathOverlap).toFixed(2)}%, below 97%`);

    const image = g.GraphicContainer!.Children![0], t = image.Transform!;
    const w = size.Width! * t.A!, h = size.Height! * t.D!;
    const sticker = g.GraphicContainer!.StickerizedGraphic as NativeRecord;
    const border = sticker.Border as { Width: number; Color: string }, b = border.Width;
    assert(/^#[0-9a-f]{6}$/i.test(border.Color), `${name}: unsupported border color`);
    // Stroke in sheet coordinates so a non-square source retains a uniform border.
    const pw = Math.ceil((w + 2 * b) * 300 / 72), ph = Math.ceil((h + 2 * b) * 300 / 72);
    const box = `${-b} ${-b} ${w + 2 * b} ${h + 2 * b}`;
    const transformedPath = transformPath(input.cutPath, t.A!, t.D!);
    const shape = path(transformedPath, rule).replace('/>', ` stroke="black" stroke-width="${2 * b}" stroke-linejoin="round" stroke-linecap="round"/>`);
    const borderMask = mask(raster(svg(pw, ph, box, shape)).pixels);
    fillHoles(borderMask, pw, ph);
    const borderComponents = components(borderMask, pw);
    if (borderComponents !== 1) errors.push(`${name}: border forms ${borderComponents} separate pieces instead of one sticker`);
    let cachedBorderOverlap: number | null = null;
    if (input.cachedBorderPath !== undefined) {
      const cachedSvg = svg(pw, ph, box, path(input.cachedBorderPath, "nonzero"));
      if (!boundsWithin(cachedSvg, -b, -b, w + 2 * b, h + 2 * b, 72 / 300)) errors.push(`${name}: stored border exceeds declared cut bounds`);
      const cached = mask(raster(cachedSvg).pixels);
      cachedBorderOverlap = agreement(cached, borderMask);
      if (cachedBorderOverlap < .98) errors.push(`${name}: stored border differs from current artwork (${(100 * cachedBorderOverlap).toFixed(2)}% overlap)`);
    }
    if (input.cachedPrintPath !== undefined) {
      const cachedSvg = svg(width, height, viewbox, path(input.cachedPrintPath, rule));
      if (!boundsWithin(cachedSvg, 0, 0, size.Width!, size.Height!, sourceTolerance)) errors.push(`${name}: stored print cut path exceeds artwork bounds`);
      const cached = mask(raster(cachedSvg).pixels);
      if (agreement(cached, cut) < .999) errors.push(`${name}: stored print cut path is stale`);
    }
    const borderPng = new PNG({ width: pw, height: ph });
    const color = [1, 3, 5].map(i => parseInt(border.Color.slice(i, i + 2), 16));
    for (let i = 0; i < borderMask.length; i++) {
      // Gray edge is a cut guide on the proof only, never printer artwork.
      const x = i % pw;
      const edge = borderMask[i] && (!x || x === pw - 1 || i < pw || i + pw >= borderMask.length ||
        !borderMask[i - 1] || !borderMask[i + 1] || !borderMask[i - pw] || !borderMask[i + pw]);
      borderPng.data.set([...(edge ? [128, 128, 128] : color), borderMask[i] ? 255 : 0], i * 4);
    }
    const gt = g.Transform!;
    body.push(`<g transform="matrix(${gt.A} ${gt.B || 0} ${gt.C || 0} ${gt.D} ${gt.E || 0} ${gt.F || 0})">${bitmap(PNG.sync.write(borderPng), w + 2 * b, h + 2 * b, -b, -b)}${bitmap(png, w, h)}</g>`);
    checks.push({ graphicId: g.GraphicId!, name, artworkPathOverlap, borderComponents, cachedBorderOverlap });
  }
  const w = STICKERPIX.width * 72, h = STICKERPIX.height * 72;
  const output = raster(svg(Math.round(STICKERPIX.width * 300), Math.round(STICKERPIX.height * 300), `0 0 ${w} ${h}`,
    `<rect width="${w}" height="${h}" fill="white"/>${body.join("")}`));
  return { png: output.asPng(), report: { ...geometry, ok: errors.length === 0, errors, warnings, checks,
    previewDpi: 300, deviceJob: false, physicalCutVerified: false } };
}

// The official decoder emits absolute M/L/C/Z commands. Reject other syntax
// instead of guessing how relative coordinates or arc radii should scale.
function transformPath(value: string, sx: number, sy: number): string {
  const token = /[MLCZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
  assert(!value.replace(token, "").replace(/[\s,]/g, ""), "Unsupported decoded path commands");
  const parts = value.match(token) || [], output: string[] = [];
  assert(parts[0] === "M", "Cut path must start with M");
  for (let i = 0; i < parts.length;) {
    const command = parts[i++];
    assert(/^[MLCZ]$/.test(command), "Expected a decoded path command");
    output.push(command);
    const count = command === "C" ? 6 : command === "Z" ? 0 : 2;
    for (let c = 0; c < count; c++) {
      const number = Number(parts[i++]) * (c % 2 ? sy : sx);
      assert(Number.isFinite(number), "Malformed or nonfinite cut coordinate");
      output.push(String(number));
    }
  }
  return output.join(" ");
}
