// Previous JavaScript packing search, kept as an independent parity oracle.
import { dilateMask, rotateMask } from "../../dist/preview.js";
import { STICKERPIX } from "../../dist/stickerpix.js";
const gridDpi = 25, padding = 2;
function shape(f, rotate) {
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
  const cells = [];
  for (let i = 0; i < expanded.data.length; i++) if (expanded.data[i]) cells.push(i);
  return { ...expanded, cells };
}

export function contourReference(footprints, maxSheets, keepUpright) {
  const variants = footprints.map(f => [shape(f, false), ...(keepUpright ? [] : [shape(f, true)])]);
  const width = Math.floor((STICKERPIX.width - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const height = Math.floor((STICKERPIX.height - 2 * STICKERPIX.inset) * gridDpi + 1e-7) + 2 * padding;
  const candidates = [];
  const indices = footprints.map((_, i) => i);
  const orders = [indices, [...indices].reverse(),
    [...indices].sort((a, b) => variants[b][0].cells.length - variants[a][0].cells.length),
    [...indices].sort((a, b) => footprints[b].heightInches - footprints[a].heightInches)];
  for (const order of orders) {
    const pages = [];
    let failed = false;
    for (const index of order) {
      let choice;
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
      if (pages.length > maxSheets) { failed = true; break; }
    }
    if (failed) continue;
    const plan = pages.map(p => p.placements);
    candidates.push(plan);
  }
  return candidates;
}
