import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { decodeCanvas, encodeCanvas, identity } from "./native.js";
import { STICKERPIX, validateStickerPix, type StickerPlacement } from "./stickerpix.js";
import { dilateMask, renderStickerPix, rotateMask, type StickerPixArtwork, type StickerFootprint } from "./preview.js";
import type { Canvas, Graphic, NativeRecord } from "./types.js";

// Coarse search is conservative: every occupied 300-DPI proof pixel reserves its
// whole search cell. Final acceptance uses independent 300-DPI contour checks.
const gridDpi = 25, padding = 2;
type Shape = { width: number; height: number; data: Uint8Array; cells: number[] };
function shape(f: StickerFootprint, rotate: boolean): Shape {
  const source = rotate ? rotateMask(f.data, f.width, f.height) : f;
  const physicalWidth = (rotate ? f.heightInches : f.widthInches) * gridDpi;
  const physicalHeight = (rotate ? f.widthInches : f.heightInches) * gridDpi;
  const width = Math.ceil(physicalWidth), height = Math.ceil(physicalHeight);
  const data = new Uint8Array(width * height);
  for (let y = 0; y < source.height; y++) for (let x = 0; x < source.width; x++) {
    if (!source.data[y * source.width + x]) continue;
    // Reserve every grid cell touched by this proof pixel's physical interval.
    const x0 = Math.floor(x * physicalWidth / source.width), x1 = Math.ceil((x + 1) * physicalWidth / source.width);
    const y0 = Math.floor(y * physicalHeight / source.height), y1 = Math.ceil((y + 1) * physicalHeight / source.height);
    for (let gy = y0; gy < y1; gy++) for (let gx = x0; gx < x1; gx++) data[gy * width + gx] = 1;
  }
  const expanded = dilateMask(data, width, height, padding);
  const cells: number[] = [];
  for (let i = 0; i < expanded.data.length; i++) if (expanded.data[i]) cells.push(i);
  return { ...expanded, cells };
}

/** Pack existing native stickers by their cut silhouettes. Sizes and artwork are unchanged.
 * Search is bounded and deterministic, and never returns more sheets than the input. */
export function nestStickerPixSheets(canvases: Canvas[], artwork: StickerPixArtwork[], keepUpright = false) {
  assert(canvases.length > 0 && typeof keepUpright === "boolean", "Supply sheets and a boolean keepUpright constraint");
  const graphics: Graphic[] = [], footprints: StickerFootprint[] = [];
  const baseline: StickerPlacement[][] = [];
  for (const canvas of canvases) {
    const geometry = validateStickerPix(canvas);
    assert(geometry.geometryOk, geometry.errors.join("; "));
    const children = canvas.CanvasRootGraphic!.GraphicContainer!.Children!;
    const unlocked = (g: Graphic): boolean => !g.LockedType && (g.GraphicContainer?.Children || []).every(unlocked);
    assert(unlocked(canvas.CanvasRootGraphic!), "Unlock native stickers before contour repacking; use locked rectangle layout to retain fixed placements");
    const ids = new Set(children.map(g => g.GraphicId));
    const proof = renderStickerPix(canvas, artwork.filter(a => ids.has(a.graphicId)));
    assert(proof.report.ok, proof.report.errors.join("; "));
    baseline.push(proof.report.stickers.map((p, index) => ({ ...p, index: graphics.length + index })));
    graphics.push(...children); footprints.push(...proof.footprints);
  }
  assert(new Set(graphics.map(g => g.GraphicId)).size === graphics.length && artwork.length === graphics.length, "Every input sticker needs a unique graphic ID and one artwork asset");
  const variants = footprints.map(f => [shape(f, false), ...(keepUpright ? [] : [shape(f, true)])]);
  const width = Math.floor((STICKERPIX.width - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const height = Math.floor((STICKERPIX.height - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const extent = (sheets: StickerPlacement[][]) => sheets.reduce((sum, page) => sum + Math.max(...page.map(p => p.y + p.height)), 0);
  const baselineAllowed = !keepUpright || baseline.flat().every(p => p.rotation === 0);
  const candidates: StickerPlacement[][][] = baselineAllowed ? [baseline] : [];
  const indices = graphics.map((_, i) => i);
  const orders = [indices, [...indices].reverse(),
    [...indices].sort((a, b) => variants[b][0].cells.length - variants[a][0].cells.length),
    [...indices].sort((a, b) => footprints[b].heightInches - footprints[a].heightInches)];
  for (const order of orders) {
    const pages: { data: Uint8Array; placements: StickerPlacement[] }[] = [];
    let failed = false;
    for (const index of order) {
      let choice: { page: number; x: number; y: number; rotation: 0 | 90; shape: Shape; bottom: number } | undefined;
      for (let page = 0; page <= pages.length && !choice; page++) {
        for (const [turn, s] of variants[index].entries()) {
          const bitmap = pages[page]?.data;
          let found = false;
          for (let y = 0; y + s.height <= height && !found; y++) for (let x = 0; x + s.width <= width; x++) {
            if (bitmap && s.cells.some(i => bitmap[(y + Math.floor(i / s.width)) * width + x + i % s.width])) continue;
            const bottom = y + s.height;
            if (!choice || bottom < choice.bottom || (bottom === choice.bottom && x < choice.x)) choice = { page, x, y, rotation: turn ? 90 : 0, shape: s, bottom };
            found = true; break;
          }
        }
      }
      if (!choice) { failed = true; break; }
      const { page, x, y, rotation, shape: s } = choice;
      if (page === pages.length) pages.push({ data: new Uint8Array(width * height), placements: [] });
      for (const i of s.cells) pages[page].data[(y + Math.floor(i / s.width)) * width + x + i % s.width] = 1;
      const f = footprints[index];
      pages[page].placements.push({ index, x: STICKERPIX.inset + x / gridDpi, y: STICKERPIX.inset + y / gridDpi,
        width: rotation ? f.heightInches : f.widthInches, height: rotation ? f.widthInches : f.heightInches, rotation });
      if (pages.length > canvases.length) { failed = true; break; }
    }
    if (failed) continue;
    const plan = pages.map(p => p.placements);
    if (plan.length <= canvases.length && (!baselineAllowed || plan.length < baseline.length ||
      (plan.length === baseline.length && extent(plan) < extent(baseline) - 1e-7))) candidates.push(plan);
  }
  candidates.sort((a, b) => a.length - b.length || extent(a) - extent(b));
  for (const best of candidates) {
    const unchanged = best === baseline;
    const packed = unchanged ? canvases.map(c => decodeCanvas(encodeCanvas(c))) : best.map((page, pageIndex) => {
      const canvas = decodeCanvas(encodeCanvas(canvases[0]));
      canvas.CanvasName = best.length === 1 ? canvases[0].CanvasName : `${canvases[0].CanvasName} - ${pageIndex + 1} of ${best.length}`;
      const children = page.map(p => {
        const g = structuredClone(graphics[p.index]);
        const border = ((g.GraphicContainer!.StickerizedGraphic as NativeRecord).Border as NativeRecord).Width as number / 72;
        const h = footprints[p.index].heightInches - 2 * border;
        g.Transform = p.rotation ? { A: 0, B: 1, C: -1, D: 0, E: (p.x + border + h) * 72, F: (p.y + border) * 72 } : identity((p.x + border) * 72, (p.y + border) * 72);
        return g;
      });
      canvas.CanvasRootGraphic!.GraphicId = randomUUID();
      canvas.CanvasRootGraphic!.DisplayName = canvas.CanvasName;
      canvas.CanvasRootGraphic!.GraphicContainer!.Children = children;
      canvas.Artboards![0].Id = randomUUID();
      return decodeCanvas(encodeCanvas(canvas));
    });
    if (packed.some(canvas => !validateStickerPix(canvas).geometryOk)) continue;
    const proofs = packed.map(canvas => {
      const ids = new Set(canvas.CanvasRootGraphic!.GraphicContainer!.Children!.map(g => g.GraphicId));
      return renderStickerPix(canvas, artwork.filter(a => ids.has(a.graphicId)));
    });
    if (!proofs.every(p => p.report.ok)) continue;
    return { canvases: packed, previews: proofs.map(p => p.png), reports: proofs.map(p => p.report),
      beforeSheets: canvases.length, afterSheets: packed.length, beforeOccupiedHeight: extent(baseline), afterOccupiedHeight: extent(best), unchanged };
  }
  throw new Error("No verified contour layout satisfies the upright constraint without adding sheets");
}
