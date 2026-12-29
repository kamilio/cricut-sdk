import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCanvas, decodeCanvas, encodeCanvas, graphicGroup, identity, placeImage } from "./native.js";
import type { Canvas, Graphic, ImageBody, NativeRecord } from "./types.js";

// Design Space 10.16.114 Gemini stickers (F459), verified against saved native projects.
// The artboard already excludes the printer's paper margins. Gap and inset below
// are conservative SDK placement choices, not claimed firmware limits.
export const STICKERPIX = Object.freeze({
  machineTypeId: 26, projectType: "F459", media: "4 x 7 Sticker Sheet",
  width: 3.7795, height: 6.6929, border: 0.08, gap: 0.08, inset: 0.08,
  minItemSize: 0.2, minDpi: 200,
});
const artboardPath = "M 0,0 L 0,481.8888 L 272.124,481.8888 L 272.124,0 Z";
const epsilon = 1e-7;
type Rect = { x: number; y: number; width: number; height: number };
export type StickerPlacement = Rect & { index: number };
export type StickerPixItem = { name: string; image: ImageBody; width: number; height: number };

function positive(value: number): boolean { return Number.isFinite(value) && value > 0; }
function isStickerPixArtboard(path: string | undefined): boolean {
  if (typeof path !== "string") return false;
  const token = /[MLZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
  if (path.replace(token, "").replace(/[\s,]/g, "")) return false;
  const parts = path.match(token) || [];
  if (![13, 16].includes(parts.length) || parts.at(-1) !== "Z") return false;
  const points: number[][] = [];
  for (let i = 0; i < parts.length - 1; i += 3) {
    if (parts[i] !== (i === 0 ? "M" : "L")) return false;
    const point = [Number(parts[i + 1]), Number(parts[i + 2])];
    if (!point.every(Number.isFinite)) return false;
    points.push(point);
  }
  if (points.length === 5) {
    const last = points.pop()!;
    if (last.some((n, i) => Math.abs(n - points[0][i]) > epsilon)) return false;
  }
  const corners = [[0, 0], [0, STICKERPIX.height * 72], [STICKERPIX.width * 72, STICKERPIX.height * 72], [STICKERPIX.width * 72, 0]];
  const ids = points.map(p => corners.findIndex(c => p.every((n, i) => Math.abs(n - c[i]) <= epsilon)));
  return !ids.includes(-1) && new Set(ids).size === 4 && ids.every((id, i) => Math.abs(id - ids[(i + 1) % 4]) % 2 === 1);
}
function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width - epsilon && a.x + a.width > b.x + epsilon &&
    a.y < b.y + b.height - epsilon && a.y + a.height > b.y + epsilon;
}

/** Pack OUTER cut bounds in inches, without rotating or shrinking artwork. */
export function layoutStickerPix(items: { width: number; height: number }[]): StickerPlacement[][] {
  assert(Array.isArray(items) && items.length > 0, "Supply at least one sticker");
  const width = STICKERPIX.width - 2 * STICKERPIX.inset;
  const height = STICKERPIX.height - 2 * STICKERPIX.inset;
  for (const [i, item] of items.entries()) {
    assert(positive(item.width) && positive(item.height), `Sticker ${i}: size must be positive finite inches`);
    assert(item.width <= width + epsilon && item.height <= height + epsilon, `Sticker ${i} does not fit the StickerPix cut area`);
  }
  // Try two stable orders. MaxRects preserves gaps even when shapes fill cavities
  // left by earlier placements. Bounding boxes deliberately overestimate contours.
  const pack = (order: number[]) => {
    const sheets: { free: Rect[]; placements: StickerPlacement[] }[] = [];
    for (const index of order) {
      const item = items[index], w = item.width + STICKERPIX.gap, h = item.height + STICKERPIX.gap;
      let best: { sheet: number; rect: Rect; score: number } | undefined;
      for (let s = 0; s < sheets.length; s++) {
        for (const rect of sheets[s].free) {
          if (w > rect.width + epsilon || h > rect.height + epsilon) continue;
          const score = Math.min(rect.width - w, rect.height - h);
          if (!best || score < best.score - epsilon) best = { sheet: s, rect, score };
        }
        if (best) break;
      }
      if (!best) {
        const rect = { x: STICKERPIX.inset, y: STICKERPIX.inset, width: width + STICKERPIX.gap, height: height + STICKERPIX.gap };
        best = { sheet: sheets.length, rect, score: 0 };
        sheets.push({ free: [rect], placements: [] });
      }
      const sheet = sheets[best.sheet], used = { x: best.rect.x, y: best.rect.y, width: w, height: h };
      sheet.placements.push({ index, x: used.x, y: used.y, width: item.width, height: item.height });
      const free: Rect[] = [];
      for (const r of sheet.free) {
        if (!intersects(r, used)) { free.push(r); continue; }
        if (used.x > r.x + epsilon) free.push({ ...r, width: used.x - r.x });
        if (used.x + w < r.x + r.width - epsilon) free.push({ ...r, x: used.x + w, width: r.x + r.width - used.x - w });
        if (used.y > r.y + epsilon) free.push({ ...r, height: used.y - r.y });
        if (used.y + h < r.y + r.height - epsilon) free.push({ ...r, y: used.y + h, height: r.y + r.height - used.y - h });
      }
      sheet.free = free.filter((r, i) => !free.some((q, j) => i !== j &&
        q.x <= r.x + epsilon && q.y <= r.y + epsilon && q.x + q.width >= r.x + r.width - epsilon &&
        q.y + q.height >= r.y + r.height - epsilon &&
        (j < i || q.width * q.height > r.width * r.height + epsilon)));
    }
    return sheets.map(s => s.placements);
  };
  const indices = items.map((_, i) => i);
  const candidates = [
    pack([...indices].sort((a, b) => items[b].height - items[a].height || items[b].width - items[a].width || a - b)),
    pack([...indices].sort((a, b) => items[b].width * items[b].height - items[a].width * items[a].height || a - b)),
  ];
  return candidates.sort((a, b) => a.length - b.length)[0];
}

/** Artwork sizes are inches, before the 0.08-inch border on each side. */
export function createStickerPixSheets(name: string, items: StickerPixItem[], userUuid: string): Canvas[] {
  assert(typeof name === "string" && name.trim(), "A project name is required");
  const plans = layoutStickerPix(items.map(item => ({ width: item.width + 2 * STICKERPIX.border, height: item.height + 2 * STICKERPIX.border })));
  return plans.map((sheet, sheetIndex) => {
    const graphics = sheet.map(p => {
      const item = items[p.index];
      const image = placeImage(item.image, { name: item.name, width: item.width, height: item.height }, userUuid);
      const sticker = graphicGroup(item.name, [image]);
      sticker.Transform = identity((p.x + STICKERPIX.border) * 72, (p.y + STICKERPIX.border) * 72);
      sticker.NativeSize = { Width: item.width * 72, Height: item.height * 72 };
      sticker.GraphicContainer = { Children: [image], StickerizedGraphic: {
        StickerType: 2, Border: { Width: STICKERPIX.border * 72, Color: "#FFFFFF" },
        CutInteriorShape: false, CutDieCutEdge: false, Cache: { Layers: [] },
      } };
      return sticker;
    });
    const canvas = createCanvas(plans.length === 1 ? name : `${name} - ${sheetIndex + 1} of ${plans.length}`, graphics);
    canvas.ProjectTypes = [STICKERPIX.projectType];
    canvas.Artboards = [{ Id: randomUUID(), Path: artboardPath, ProjectTypes: [STICKERPIX.projectType], Intent: { FilterIds: [STICKERPIX.projectType] } }];
    const normalized = decodeCanvas(encodeCanvas(canvas));
    const report = validateStickerPix(normalized);
    assert(report.ok, report.errors.join("; "));
    return normalized;
  });
}

/** Validate the supported SDK sheet structure. Unsupported geometry fails closed. */
export function validateStickerPix(canvas: Canvas) {
  const errors: string[] = [], warnings: string[] = [], bounds: (Rect & { name: string })[] = [];
  const require = (value: unknown, message: string) => { if (!value) errors.push(message); };
  require(canvas.ProjectTypes?.length === 1 && canvas.ProjectTypes[0] === "F459", "Expected StickerPix sticker intent F459");
  require(canvas.CanvasType === 0, "Expected an OpenCanvas StickerPix project");
  const board = canvas.Artboards?.[0];
  require(canvas.Artboards?.length === 1 && isStickerPixArtboard(board?.Path), "Expected one 3.7795 x 6.6929-inch StickerPix artboard");
  const unscaled = (g?: Graphic) => {
    const t = g?.Transform;
    return t && t.A === 1 && t.D === 1 && !t.B && !t.C && [t.E ?? 0, t.F ?? 0].every(Number.isFinite);
  };
  const root = canvas.CanvasRootGraphic;
  require(unscaled(root) && !root?.Transform?.E && !root?.Transform?.F && root?.Visible !== false && !!root?.GraphicContainer?.GraphicGroup, "Expected an untransformed visible sheet root");
  const stickers = root?.GraphicContainer?.Children || [];
  require(stickers.length > 0, "The sheet has no stickers");
  for (const [index, g] of stickers.entries()) {
    const name = g.DisplayName || `Sticker ${index}`, s = g.GraphicContainer?.StickerizedGraphic as NativeRecord | undefined;
    const border = (s?.Border as NativeRecord)?.Width;
    const children = g.GraphicContainer?.Children || [], image = children[0], t = image?.Transform;
    const layers: Graphic[] = [];
    const visit = (n: Graphic, top: boolean) => {
      if (!top) require(unscaled(n) && !n.Transform?.E && !n.Transform?.F, `${name}: unsupported nested transform`);
      require(n.Visible !== false, `${name}: hidden artwork is unsupported`);
      if (n.LayerGraphic) layers.push(n);
      else require(!!n.GraphicContainer?.GraphicGroup, `${name}: expected a raster image group`);
      for (const child of n.GraphicContainer?.Children || []) visit(child, false);
    };
    require(unscaled(g) && g.Visible !== false && children.length === 1 && s?.StickerType === 2 && s.CutInteriorShape === false && s.CutDieCutEdge === false,
      `${name}: expected one visible kiss-cut sticker without interior cuts`);
    require(typeof border === "number" && border >= 0.2 / 2.54 * 72, `${name}: border must be at least 2 mm`);
    if (image) visit(image, true);
    const layer = layers[0]?.LayerGraphic, size = layer?.LayerNativeSize;
    require(layers.length === 1 && layer?.LayerOutputType === 3 && !!layer.LayerFill?.FillBitmap && !!layer.LayerData, `${name}: expected one Print Then Cut bitmap layer`);
    require(t && positive(t.A ?? 0) && positive(t.D ?? 0) && !t.B && !t.C && !t.E && !t.F, `${name}: unsupported image placement`);
    const w = (size?.Width ?? NaN) * (t?.A ?? NaN) / 72, h = (size?.Height ?? NaN) * (t?.D ?? NaN) / 72;
    require(positive(w) && positive(h) && w >= STICKERPIX.minItemSize && h >= STICKERPIX.minItemSize, `${name}: artwork must be at least 0.2 inches in both dimensions`);
    const fill = layer?.LayerFill?.FillBitmap;
    const pixels = (fill?.PrintMetaData as NativeRecord)?.FillSize as { Width?: number; Height?: number } | undefined;
    if (!positive(pixels?.Width ?? NaN) || !positive(pixels?.Height ?? NaN)) warnings.push(`${name}: print resolution is unknown`);
    else if (Math.min(pixels!.Width! / w, pixels!.Height! / h) < STICKERPIX.minDpi) warnings.push(`${name}: print resolution is below 200 DPI`);
    const b = typeof border === "number" ? border / 72 : NaN;
    const r = { name, x: (g.Transform?.E ?? 0) / 72 - b, y: (g.Transform?.F ?? 0) / 72 - b, width: w + 2 * b, height: h + 2 * b };
    require(Object.values(r).filter(v => typeof v === "number").every(Number.isFinite) && r.x >= STICKERPIX.inset - epsilon && r.y >= STICKERPIX.inset - epsilon &&
      r.x + r.width <= STICKERPIX.width - STICKERPIX.inset + epsilon && r.y + r.height <= STICKERPIX.height - STICKERPIX.inset + epsilon,
      `${name}: cut border exceeds the safe sheet area`);
    bounds.push(r);
  }
  for (let i = 0; i < bounds.length; i++) for (let j = i + 1; j < bounds.length; j++) {
    const a = bounds[i], b = bounds[j];
    require(!intersects({ ...a, width: a.width + STICKERPIX.gap, height: a.height + STICKERPIX.gap },
      { ...b, width: b.width + STICKERPIX.gap, height: b.height + STICKERPIX.gap }), `${a.name} and ${b.name}: less than 0.08 inches between cut bounds`);
  }
  return { ok: errors.length === 0, errors, warnings, machine: "StickerPix Print + Cut", media: STICKERPIX.media, stickers: bounds };
}
