import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCanvas, decodeCanvas, encodeCanvas, graphicGroup, identity, placeImage, validateCanvas } from "./native.js";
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
export type StickerPlacement = Rect & { index: number; rotation: 0 | 90 };
export type StickerLayoutItem = { width: number; height: number; keepUpright?: boolean;
  locked?: { sheet: number; x: number; y: number; rotation?: 0 | 90 } };
export type StickerPixItem = StickerLayoutItem & { name: string; image: ImageBody };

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

/** Pack OUTER cut bounds in inches. Quarter-turns are allowed; sizes never shrink. */
export function layoutStickerPix(items: StickerLayoutItem[]): StickerPlacement[][] {
  assert(Array.isArray(items) && items.length > 0, 'Supply at least one sticker as a JSON array: [{"name":"Sticker","width":1,"height":1.2}]');
  const width = STICKERPIX.width - 2 * STICKERPIX.inset;
  const height = STICKERPIX.height - 2 * STICKERPIX.inset;
  for (const [i, item] of items.entries()) {
    assert(positive(item.width) && positive(item.height), `Sticker ${i}: size must be positive finite inches`);
    assert(item.keepUpright === undefined || typeof item.keepUpright === "boolean", `Sticker ${i}: keepUpright must be boolean`);
    assert(item.locked === undefined || (item.locked && typeof item.locked === "object" && !Array.isArray(item.locked)), `Sticker ${i}: invalid locked placement`);
    assert((item.width <= width + epsilon && item.height <= height + epsilon) ||
      (item.height <= width + epsilon && item.width <= height + epsilon), `Sticker ${i} does not fit the StickerPix cut area`);
  }
  // Compare orders and fit heuristics, including a baseline without rotation.
  // Bounding boxes deliberately overestimate contours to preserve cut clearance.
  const occupy = (sheet: { free: Rect[]; placements: StickerPlacement[] }, used: Rect) => {
    const w = used.width, h = used.height;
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
  };
  const pack = (order: number[], rotate: boolean, areaFit: boolean) => {
    const sheets: { free: Rect[]; placements: StickerPlacement[] }[] = [];
    for (const [index, item] of items.entries()) {
      const p = item.locked; if (!p) continue;
      const rotation = p.rotation ?? 0, w = rotation ? item.height : item.width, h = rotation ? item.width : item.height;
      assert(Number.isInteger(p.sheet) && p.sheet >= 0 && p.sheet < items.length && [p.x, p.y].every(Number.isFinite), "Invalid locked sticker position");
      assert((rotation === 0 || rotation === 90) && !(item.keepUpright && rotation), "Locked rotation conflicts with keepUpright");
      assert(p.x >= STICKERPIX.inset - epsilon && p.y >= STICKERPIX.inset - epsilon && p.x + w <= STICKERPIX.width - STICKERPIX.inset + epsilon &&
        p.y + h <= STICKERPIX.height - STICKERPIX.inset + epsilon, "Locked sticker exceeds the safe sheet area");
      while (sheets.length <= p.sheet) sheets.push({ free: [{ x: STICKERPIX.inset, y: STICKERPIX.inset, width: width + STICKERPIX.gap, height: height + STICKERPIX.gap }], placements: [] });
      const sheet = sheets[p.sheet], used = { x: p.x, y: p.y, width: w + STICKERPIX.gap, height: h + STICKERPIX.gap };
      assert(!sheet.placements.some(q => intersects(used, { ...q, width: q.width + STICKERPIX.gap, height: q.height + STICKERPIX.gap })), "Locked stickers overlap or violate cut clearance");
      sheet.placements.push({ index, rotation, x: p.x, y: p.y, width: w, height: h });
      occupy(sheet, used);
    }
    for (const index of order) {
      if (items[index].locked) continue;
      const item = items[index];
      let best: { sheet: number; rect: Rect; score: number; rotation: 0 | 90; w: number; h: number } | undefined;
      for (let s = 0; s <= sheets.length; s++) {
        const free = sheets[s]?.free || [{ x: STICKERPIX.inset, y: STICKERPIX.inset, width: width + STICKERPIX.gap, height: height + STICKERPIX.gap }];
        for (const rect of free) for (const rotation of (rotate && !item.keepUpright ? [0, 90] : [0]) as (0 | 90)[]) {
          const w = (rotation ? item.height : item.width) + STICKERPIX.gap;
          const h = (rotation ? item.width : item.height) + STICKERPIX.gap;
          if (w > rect.width + epsilon || h > rect.height + epsilon) continue;
          const score = areaFit ? rect.width * rect.height - w * h : Math.min(rect.width - w, rect.height - h);
          if (!best || score < best.score - epsilon) best = { sheet: s, rect, score, rotation, w, h };
        }
        if (best) break;
      }
      if (!best) return undefined; // This order's unrotated baseline may not fit.
      if (best.sheet === sheets.length) sheets.push({ free: [best.rect], placements: [] });
      const { w, h, rotation } = best;
      const sheet = sheets[best.sheet], used = { x: best.rect.x, y: best.rect.y, width: w, height: h };
      sheet.placements.push({ index, rotation, x: used.x, y: used.y, width: rotation ? item.height : item.width, height: rotation ? item.width : item.height });
      occupy(sheet, used);
    }
    if (sheets.some(s => !s.placements.length)) return undefined;
    return sheets.map(s => s.placements);
  };
  const indices = items.map((_, i) => i);
  const orders = [
    [...indices].sort((a, b) => items[b].height - items[a].height || items[b].width - items[a].width || a - b),
    ...[(s: typeof items[number]) => s.width * s.height, (s: typeof items[number]) => s.width,
      (s: typeof items[number]) => Math.max(s.width, s.height), (s: typeof items[number]) => s.width + s.height]
      .map(score => [...indices].sort((a, b) => score(items[b]) - score(items[a]) || a - b)),
  ];
  // A small deterministic search breaks greedy ordering traps on mixed animals.
  let seed = 4711;
  for (let trial = 0; trial < 12; trial++) {
    const order = [...indices];
    for (let i = order.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1); [order[i], order[j]] = [order[j], order[i]];
    }
    orders.push(order);
  }
  const candidates: StickerPlacement[][][] = [];
  for (const order of orders) for (const rotate of [false, true]) for (const areaFit of [false, true]) {
    const result = pack(order, rotate, areaFit); if (result) candidates.push(result);
  }
  assert(candidates.length, "No layout satisfies the locked positions and rotation constraints");
  const extent = (sheets: StickerPlacement[][]) => sheets.reduce((sum, sheet) => sum + Math.max(...sheet.map(p => p.y + p.height)), 0);
  const turns = (sheets: StickerPlacement[][]) => sheets.flat().filter(p => p.rotation).length;
  return candidates.sort((a, b) => {
    const difference = extent(a) - extent(b);
    return a.length - b.length || (Math.abs(difference) > epsilon ? difference : turns(a) - turns(b));
  })[0];
}

/** Artwork sizes are inches, before the 0.08-inch border on each side. */
export function createStickerPixSheets(name: string, items: StickerPixItem[], userUuid: string): Canvas[] {
  assert(typeof name === "string" && name.trim(), "A project name is required");
  const plans = layoutStickerPix(items.map(item => ({ width: item.width + 2 * STICKERPIX.border, height: item.height + 2 * STICKERPIX.border, keepUpright: item.keepUpright, locked: item.locked })));
  return plans.map((sheet, sheetIndex) => {
    const graphics = sheet.map(p => {
      const item = items[p.index];
      const image = placeImage(item.image, { name: item.name, width: item.width, height: item.height }, userUuid);
      const sticker = graphicGroup(item.name, [image]);
      if (item.locked) sticker.LockedType = 2; // Native user lock survives later layout attempts.
      sticker.Transform = identity((p.x + STICKERPIX.border) * 72, (p.y + STICKERPIX.border) * 72);
      if (p.rotation) sticker.Transform = { A: 0, B: 1, C: -1, D: 0,
        E: (p.x + STICKERPIX.border + item.height) * 72, F: (p.y + STICKERPIX.border) * 72 };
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

/** Replace one sticker, retaining its outer top-left position and quarter-turn.
 * maxSize includes the existing border. Reject collisions instead of moving neighbors. */
export function replaceStickerPixImage(canvas: Canvas, graphicId: string,
  item: { name: string; image: ImageBody; maxSize: number }, userUuid: string): Canvas {
  const before = validateStickerPix(canvas);
  assert(before.ok, before.errors.join("; "));
  assert(positive(item.maxSize), "Maximum outer size must be positive finite inches");
  const result = decodeCanvas(encodeCanvas(canvas));
  const stickers = result.CanvasRootGraphic!.GraphicContainer!.Children!;
  const index = stickers.findIndex(g => g.GraphicId === graphicId);
  assert(index >= 0, "Sticker graphic ID was not found");
  const g = stickers[index], p = before.stickers[index];
  const sticker = g.GraphicContainer!.StickerizedGraphic as NativeRecord;
  const border = (sticker.Border as NativeRecord).Width as number / 72;
  assert(item.maxSize > border * 2, "Maximum outer size must exceed the border on both sides");
  const image = placeImage(item.image, { name: item.name, width: 1, height: 1 }, userUuid);
  const size = image.NativeSize!, scale = (item.maxSize - border * 2) / Math.max(size.Width!, size.Height!);
  const width = size.Width! * scale, height = size.Height! * scale;
  image.Transform = { ...identity(), A: scale * 72, D: scale * 72 };
  g.GraphicId = randomUUID();
  g.DisplayName = item.name;
  g.NativeSize = { Width: width * 72, Height: height * 72 };
  g.Transform = p.rotation ? { A: 0, B: 1, C: -1, D: 0,
    E: (p.x + border + height) * 72, F: (p.y + border) * 72 } : identity((p.x + border) * 72, (p.y + border) * 72);
  g.GraphicContainer!.Children = [image];
  // Includes unknown cache fields which can still refer to the previous graphic.
  sticker.Cache = { Layers: [] };
  const report = validateStickerPix(result);
  assert(report.ok, report.errors.join("; "));
  return decodeCanvas(encodeCanvas(result));
}

/** Validate the supported SDK sheet structure. Unsupported geometry fails closed. */
export function validateStickerPix(canvas: Canvas) {
  const errors: string[] = [], warnings: string[] = [], bounds: (Rect & { graphicId: string; name: string; rotation: 0 | 90 })[] = [];
  const overlappingBounds: { a: number; b: number }[] = [];
  const require = (value: unknown, message: string) => { if (!value) errors.push(message); };
  require(canvas.ProjectTypes?.length === 1 && canvas.ProjectTypes[0] === "F459", "Expected StickerPix sticker intent F459");
  require(canvas.CanvasType === 0, "Expected an OpenCanvas StickerPix project");
  const board = canvas.Artboards?.[0];
  require(canvas.Artboards?.length === 1 && isStickerPixArtboard(board?.Path), "Expected one 3.7795 x 6.6929-inch StickerPix artboard");
  require(Array.isArray(board?.ProjectTypes) && board.ProjectTypes.length === 1 && board.ProjectTypes[0] === STICKERPIX.projectType &&
    Array.isArray((board?.Intent as NativeRecord)?.FilterIds) &&
    JSON.stringify((board?.Intent as NativeRecord).FilterIds) === JSON.stringify([STICKERPIX.projectType]), "Artboard intent must match StickerPix F459");
  try { validateCanvas(canvas); } catch { errors.push("Invalid native canvas structure or duplicate graphic IDs"); }
  const unscaled = (g?: Graphic) => {
    const t = g?.Transform;
    return t && t.A === 1 && t.D === 1 && !t.B && !t.C && [t.E ?? 0, t.F ?? 0].every(Number.isFinite);
  };
  const root = canvas.CanvasRootGraphic;
  require(unscaled(root) && !root?.Transform?.E && !root?.Transform?.F && root?.Visible !== false && !root?.MirrorHorizontal && !root?.MirrorVertical && !!root?.GraphicContainer?.GraphicGroup, "Expected an untransformed visible sheet root");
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
      require(!n.MirrorHorizontal && !n.MirrorVertical, `${name}: mirrored artwork is unsupported`);
      if (n.LayerGraphic) layers.push(n);
      else require(!!n.GraphicContainer?.GraphicGroup, `${name}: expected a raster image group`);
      for (const child of n.GraphicContainer?.Children || []) visit(child, false);
    };
    const rotated = g.Transform?.A === 0 && g.Transform.B === 1 && g.Transform.C === -1 && g.Transform.D === 0;
    require((unscaled(g) || rotated) && g.Visible !== false && !g.MirrorHorizontal && !g.MirrorVertical && children.length === 1 && s?.StickerType === 2 && s.CutInteriorShape === false && s.CutDieCutEdge === false,
      `${name}: expected one visible kiss-cut sticker without interior cuts`);
    require(typeof border === "number" && border >= 0.2 / 2.54 * 72, `${name}: border must be at least 2 mm`);
    if (image) visit(image, true);
    const layer = layers[0]?.LayerGraphic, size = layer?.LayerNativeSize;
    require(layers.length === 1 && layer?.LayerOutputType === 3 && !layer.LayerPolarity && layer.LayerFill?.FillType === 2 && !!layer.LayerFill.FillBitmap && !!layer.LayerData, `${name}: expected one Print Then Cut bitmap layer`);
    require(!(layer?.LayerStroke as NativeRecord)?.StrokeType, `${name}: visible artwork strokes are unsupported`);
    require(t && positive(t.A ?? 0) && positive(t.D ?? 0) && !t.B && !t.C && !t.E && !t.F, `${name}: unsupported image placement`);
    const w = (size?.Width ?? NaN) * (t?.A ?? NaN) / 72, h = (size?.Height ?? NaN) * (t?.D ?? NaN) / 72;
    require(positive(w) && positive(h) && w >= STICKERPIX.minItemSize && h >= STICKERPIX.minItemSize, `${name}: artwork must be at least 0.2 inches in both dimensions`);
    const fill = layer?.LayerFill?.FillBitmap;
    const pixels = (fill?.PrintMetaData as NativeRecord)?.FillSize as { Width?: number; Height?: number } | undefined;
    if (!positive(pixels?.Width ?? NaN) || !positive(pixels?.Height ?? NaN)) warnings.push(`${name}: print resolution is unknown`);
    else if (Math.min(pixels!.Width! / w, pixels!.Height! / h) < STICKERPIX.minDpi) warnings.push(`${name}: print resolution is below 200 DPI`);
    const b = typeof border === "number" ? border / 72 : NaN;
    const rotation: 0 | 90 = rotated ? 90 : 0;
    const r = { graphicId: g.GraphicId || "", name, rotation, x: (g.Transform?.E ?? 0) / 72 - b - (rotated ? h : 0),
      y: (g.Transform?.F ?? 0) / 72 - b, width: (rotated ? h : w) + 2 * b, height: (rotated ? w : h) + 2 * b };
    require(Object.values(r).filter(v => typeof v === "number").every(Number.isFinite) && r.x >= STICKERPIX.inset - epsilon && r.y >= STICKERPIX.inset - epsilon &&
      r.x + r.width <= STICKERPIX.width - STICKERPIX.inset + epsilon && r.y + r.height <= STICKERPIX.height - STICKERPIX.inset + epsilon,
      `${name}: cut border exceeds the safe sheet area`);
    bounds.push(r);
  }
  for (let i = 0; i < bounds.length; i++) for (let j = i + 1; j < bounds.length; j++) {
    const a = bounds[i], b = bounds[j];
    if (intersects({ ...a, width: a.width + STICKERPIX.gap, height: a.height + STICKERPIX.gap },
      { ...b, width: b.width + STICKERPIX.gap, height: b.height + STICKERPIX.gap })) overlappingBounds.push({ a: i, b: j });
  }
  return { ok: errors.length === 0 && !overlappingBounds.length, geometryOk: errors.length === 0,
    errors: [...errors, ...overlappingBounds.map(({ a, b }) => `${bounds[a].name} and ${bounds[b].name}: less than 0.08 inches between cut bounds; contour verification required`)],
    overlappingBounds, warnings, machine: "StickerPix Print + Cut", media: STICKERPIX.media, stickers: bounds };
}
