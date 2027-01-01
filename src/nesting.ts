import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decodeCanvas, encodeCanvas, identity } from "./native.js";
import { STICKERPIX, validateStickerPix, type StickerPlacement } from "./stickerpix.js";
import { renderStickerPix, type StickerPixArtwork, type StickerFootprint } from "./preview.js";
import { contourPlans } from "./renderer.js";
import type { Canvas, Graphic, NativeRecord } from "./types.js";

// Coarse search is conservative: every occupied 300-DPI proof pixel reserves its
// whole search cell. Final acceptance uses independent 300-DPI contour checks.
const gridDpi = 25, padding = 2;
/** Pack existing native stickers by their cut silhouettes. Sizes and artwork are unchanged.
 * Search is bounded and deterministic, and never returns more sheets than the input. */
export function nestStickerPixSheets(canvases: Canvas[], artwork: StickerPixArtwork[], keepUpright = false) {
  assert(canvases.length > 0 && typeof keepUpright === "boolean", "Supply sheets and a boolean keepUpright constraint");
  const graphics: Graphic[] = [], footprints: StickerFootprint[] = [];
  const baseline: StickerPlacement[][] = [];
  const initialProofs: ReturnType<typeof renderStickerPix>[] = [];
  for (const canvas of canvases) {
    const geometry = validateStickerPix(canvas);
    assert(geometry.geometryOk, geometry.errors.join("; "));
    const children = canvas.CanvasRootGraphic!.GraphicContainer!.Children!;
    const unlocked = (g: Graphic): boolean => !g.LockedType && (g.GraphicContainer?.Children || []).every(unlocked);
    assert(unlocked(canvas.CanvasRootGraphic!), "Unlock native stickers before contour repacking; use locked rectangle layout to retain fixed placements");
    const ids = new Set(children.map(g => g.GraphicId));
    const proof = renderStickerPix(canvas, artwork.filter(a => ids.has(a.graphicId)));
    assert(proof.report.ok, proof.report.errors.join("; "));
    initialProofs.push(proof);
    baseline.push(proof.report.stickers.map((p, index) => ({ ...p, index: graphics.length + index })));
    graphics.push(...children); footprints.push(...proof.footprints);
  }
  assert(new Set(graphics.map(g => g.GraphicId)).size === graphics.length && artwork.length === graphics.length, "Every input sticker needs a unique graphic ID and one artwork asset");
  const width = Math.floor((STICKERPIX.width - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const height = Math.floor((STICKERPIX.height - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const extent = (sheets: StickerPlacement[][]) => sheets.reduce((sum, page) => sum + Math.max(...page.map(p => p.y + p.height)), 0);
  const baselineAllowed = !keepUpright || baseline.flat().every(p => p.rotation === 0);
  const candidates: StickerPlacement[][][] = baselineAllowed ? [baseline] : [];
  for (const placements of contourPlans(footprints, width, height, canvases.length, keepUpright)) {
    const plan = placements.map(page => page.map(p => ({ ...p,
      x: STICKERPIX.inset + p.x / gridDpi, y: STICKERPIX.inset + p.y / gridDpi,
      width: p.rotation ? footprints[p.index].heightInches : footprints[p.index].widthInches,
      height: p.rotation ? footprints[p.index].widthInches : footprints[p.index].heightInches })));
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
    const proofs = packed.map((canvas, index) => {
      if (unchanged && isDeepStrictEqual(canvas, canvases[index])) return initialProofs[index];
      const ids = new Set(canvas.CanvasRootGraphic!.GraphicContainer!.Children!.map(g => g.GraphicId));
      return renderStickerPix(canvas, artwork.filter(a => ids.has(a.graphicId)));
    });
    if (!proofs.every(p => p.report.ok)) continue;
    return { canvases: packed, previews: proofs.map(p => p.png), reports: proofs.map(p => p.report),
      beforeSheets: canvases.length, afterSheets: packed.length, beforeOccupiedHeight: extent(baseline), afterOccupiedHeight: extent(best), unchanged };
  }
  throw new Error("No verified contour layout satisfies the upright constraint without adding sheets");
}
