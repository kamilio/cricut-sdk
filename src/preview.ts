import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createRenderer } from "./renderer.js";
import { readPng } from "./png.js";
import { validateStickerPix, STICKERPIX } from "./stickerpix.js";
import type { Canvas, Graphic, NativeLayer, NativeRecord } from "./types.js";

export type StickerPixArtwork = {
  graphicId: string; png: Uint8Array; cutPath: string;
  cachedBorderPath?: string; cachedPrintPath?: string;
};
export type StickerFootprint = { graphicId: string; data: Uint8Array; width: number; height: number; widthInches: number; heightInches: number };

export function rotateMask(data: Uint8Array, width: number, height: number) {
  const rotated = new Uint8Array(data.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rotated[x * height + height - 1 - y] = data[y * width + x];
  return { data: rotated, width: height, height: width };
}

/** Conservative square dilation, including padding beyond the source bitmap. */
export function dilateMask(source: Uint8Array, sw: number, sh: number, radius: number) {
  const width = sw + radius * 2, height = sh + radius * 2;
  const padded = new Uint8Array(width * height), horizontal = new Uint8Array(width * height), data = new Uint8Array(width * height);
  for (let y = 0; y < sh; y++) padded.set(source.subarray(y * sw, (y + 1) * sw), (y + radius) * width + radius);
  for (let y = 0; y < height; y++) {
    let count = 0;
    for (let x = 0; x <= radius; x++) count += padded[y * width + x];
    for (let x = 0; x < width; x++) {
      horizontal[y * width + x] = Number(count > 0);
      if (x >= radius) count -= padded[y * width + x - radius];
      if (x + radius + 1 < width) count += padded[y * width + x + radius + 1];
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y <= radius; y++) count += horizontal[y * width + x];
    for (let y = 0; y < height; y++) {
      data[y * width + x] = Number(count > 0);
      if (y >= radius) count -= horizontal[(y - radius) * width + x];
      if (y + radius + 1 < height) count += horizontal[(y + radius + 1) * width + x];
    }
  }
  return { data, width, height };
}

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
  assert(![border, print].some(g => (g.LayerGraphic?.LayerStroke as NativeRecord)?.StrokeType) &&
    !print.LayerGraphic?.LayerPolarity, `${g.DisplayName}: unsupported cached stroke or polarity`);
  const t = border.Transform;
  const settings = (g.GraphicContainer!.StickerizedGraphic as NativeRecord).Border as NativeRecord;
  assert(border.LayerGraphic?.LayerFill?.FillType === 1 && border.LayerGraphic.LayerFill.FillSolidColor === settings.Color &&
    !border.LayerGraphic.LayerPolarity, `${g.DisplayName}: unsupported cached border fill`);
  assert(t?.A === 1 && t.D === 1 && !t.B && !t.C && !t.E && !t.F && border.Visible !== false && print.Visible !== false &&
    !border.MirrorHorizontal && !border.MirrorVertical && !print.MirrorHorizontal && !print.MirrorVertical,
    `${g.DisplayName}: unsupported cached border transform`);
  assert(isDeepStrictEqual(print.Transform, g.GraphicContainer!.Children![0].Transform) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerFill, layer.LayerFill) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerNativeSize, layer.LayerNativeSize) &&
    isDeepStrictEqual(print.LayerGraphic!.LayerContourDetails, layer.LayerContourDetails), `${g.DisplayName}: stale cached print artwork`);
  return { border, print };
}

function boundsWithin(b: number[] | null, x: number, y: number, width: number, height: number, tolerance: number): boolean {
  return !!b && b.every(Number.isFinite) && b[2] > 0 && b[3] > 0 &&
    b[0] >= x - tolerance && b[1] >= y - tolerance &&
    b[0] + b[2] <= x + width + tolerance && b[1] + b[3] <= y + height + tolerance;
}
/** Raster layout proof at 300 DPI, not a calibrated JPEG/PLT device job.
 * Compare current artwork to its native path and any stored border cache. */
export function renderStickerPix(canvas: Canvas, artwork: StickerPixArtwork[]) {
  const geometry = validateStickerPix(canvas);
  assert(geometry.geometryOk, geometry.errors.join("; "));
  const errors: string[] = [], warnings = [...geometry.warnings];
  const checks: { graphicId: string; name: string; artworkPathOverlap: number; borderComponents: number;
    cachedBorderOverlap: number | null; outlineSource: "stored" | "derived" }[] = [];
  const groups = canvas.CanvasRootGraphic!.GraphicContainer!.Children!;
  assert(artwork.length === groups.length && new Set(artwork.map(a => a.graphicId)).size === artwork.length,
    "Supply exactly one artwork entry for each sticker graphic ID");
  const footprints: StickerFootprint[] = [];
  const renderer = createRenderer(STICKERPIX.width * 72, STICKERPIX.height * 72);
  try {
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
      const png = Buffer.from(input.png.buffer, input.png.byteOffset, input.png.byteLength);
      assert(png.length >= 24 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), `${name}: expected a PNG`);
      const t = g.GraphicContainer!.Children![0].Transform!;
      const gt = g.Transform!;
      const sticker = g.GraphicContainer!.StickerizedGraphic as NativeRecord;
      const border = sticker.Border as { Width: number; Color: string }, b = border.Width;
      let rendered;
      try {
        assert(typeof input.cutPath === "string", "Invalid decoded SVG cut path");
        const cutPath = input.cutPath;
        assert(/^#[0-9a-f]{6}$/i.test(border.Color), `${name}: unsupported border color`);
        const { cachedBorderPath, cachedPrintPath } = input;
        assert([cachedBorderPath, cachedPrintPath].every(value => value === undefined || typeof value === "string"), "Invalid decoded SVG cut path");
        rendered = renderer.add({ nativeWidth: size.Width!, nativeHeight: size.Height!, scaleX: t.A!, scaleY: t.D!,
          transform: [gt.A!, gt.B || 0, gt.C || 0, gt.D!, gt.E || 0, gt.F || 0], border: b,
          color: [1, 3, 5].map(i => parseInt(border.Color.slice(i, i + 2), 16)), fillRule: layer.LayerFill!.FillRule === 1 ? 1 : 2,
          cutPath, cachedBorderPath, cachedPrintPath, x: p.x, y: p.y, rotation: !!p.rotation }, png);
      } catch (error) {
        // Preserve the established PNG errors when strict native decoding fails.
        readPng(png);
        throw error;
      }
      const c = rendered.check;
      const metadata = (fill.PrintMetaData as NativeRecord)?.FillSize as { Width?: number; Height?: number } | undefined;
      if (metadata?.Width !== c.pixelWidth || metadata?.Height !== c.pixelHeight) errors.push(`${name}: print bitmap dimensions differ from native resolution metadata`);
      const actualDpi = Math.min(c.pixelWidth / (size.Width! * t.A! / 72), c.pixelHeight / (size.Height! * t.D! / 72));
      if (actualDpi < STICKERPIX.minDpi && !warnings.includes(`${name}: print resolution is below 200 DPI`)) warnings.push(`${name}: actual print resolution is below 200 DPI`);
      const sourceTolerance = 2 * Math.max(1, size.Width! / c.pixelWidth, size.Height! / c.pixelHeight) + .01;
      if (!boundsWithin(c.cutBounds, 0, 0, size.Width!, size.Height!, sourceTolerance)) errors.push(`${name}: cut path exceeds native artwork bounds`);
      const artworkPathOverlap = c.artworkPathOverlap;
      if (artworkPathOverlap < .97) errors.push(`${name}: artwork and native cut path overlap ${(100 * artworkPathOverlap).toFixed(2)}%, below 97%`);
      const w = size.Width! * t.A!, h = size.Height! * t.D!;
      footprints.push({ graphicId: g.GraphicId!, ...rendered.footprint, widthInches: (w + 2 * b) / 72, heightInches: (h + 2 * b) / 72 });
      const borderComponents = c.borderComponents;
      if (borderComponents !== 1) errors.push(`${name}: border forms ${borderComponents} separate pieces instead of one sticker`);
      const cachedBorderOverlap = c.cachedBorderOverlap;
      if (input.cachedBorderPath !== undefined) {
        if (!boundsWithin(c.cachedBorderBounds, -b, -b, w + 2 * b, h + 2 * b, 72 / 300)) errors.push(`${name}: stored border exceeds declared cut bounds`);
        if (c.cachedBorderComponents !== 1) errors.push(`${name}: stored border has disconnected pieces`);
        if (c.cachedBorderHoles) errors.push(`${name}: stored kiss-cut border has interior holes`);
        if (cachedBorderOverlap! < .98) errors.push(`${name}: stored border differs from current artwork (${(100 * cachedBorderOverlap!).toFixed(2)}% overlap)`);
      }
      if (input.cachedPrintPath !== undefined) {
        if (!boundsWithin(c.cachedPrintBounds, 0, 0, size.Width!, size.Height!, sourceTolerance)) errors.push(`${name}: stored print cut path exceeds artwork bounds`);
        if (c.cachedPrintOverlap! < .999) errors.push(`${name}: stored print cut path is stale`);
      }
      checks.push({ graphicId: g.GraphicId!, name, artworkPathOverlap, borderComponents, cachedBorderOverlap,
        outlineSource: input.cachedBorderPath === undefined ? "derived" : "stored" });
    }
    const collisions = renderer.collisions(geometry.overlappingBounds, Math.ceil(STICKERPIX.gap * 300 / 2) + 1);
    for (const index of collisions) {
      const { a, b } = geometry.overlappingBounds[index];
      errors.push(`${geometry.stickers[a].name} and ${geometry.stickers[b].name}: cut contours overlap or violate 0.08-inch clearance`);
    }
    return { png: renderer.finish(), footprints, report: { ...geometry, ok: errors.length === 0, errors, warnings, checks,
      previewDpi: 300, deviceJob: false, physicalCutVerified: false } };
  } finally { renderer.dispose(); }
}
