import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { STICKERPIX, layoutStickerPix, createStickerPixSheets, validateStickerPix, graphicGroup, encodeCanvas, decodeCanvas, encodeNative, createCricutSDK, IMAGE_MEDIA_TYPE } from "../dist/index.js";

const image = () => ({ ImageRootGraphic: graphicGroup("upload", [{
  GraphicId: "layer", Transform: { A: 1, D: 1 }, Visible: true,
  LayerGraphic: { LayerOutputType: 3, LayerNativeSize: { Width: 500, Height: 600 }, LayerData: new Uint8Array([1]),
    LayerFill: { FillType: 2, FillBitmap: { PrintMetaData: { FillSize: { Width: 500, Height: 600 } } } } },
}]) });
const items = (count = 12) => Array.from({ length: count }, (_, i) => ({ name: `animal ${i}`, image: image(), width: 1.28, height: 1.54 }));

function checkLayout(sizes, sheets) {
  const seen = new Set();
  for (const sheet of sheets) {
    for (const a of sheet) {
      assert(!seen.has(a.index)); seen.add(a.index);
      assert.equal(a.width, a.rotation ? sizes[a.index].height : sizes[a.index].width);
      assert.equal(a.height, a.rotation ? sizes[a.index].width : sizes[a.index].height);
      assert(a.x >= STICKERPIX.inset - 1e-7 && a.y >= STICKERPIX.inset - 1e-7);
      assert(a.x + a.width <= STICKERPIX.width - STICKERPIX.inset + 1e-7);
      assert(a.y + a.height <= STICKERPIX.height - STICKERPIX.inset + 1e-7);
    }
    for (let i = 0; i < sheet.length; i++) for (let j = i + 1; j < sheet.length; j++) {
      const a = sheet[i], b = sheet[j], gap = STICKERPIX.gap - 1e-7;
      assert(a.x + a.width + gap <= b.x || b.x + b.width + gap <= a.x ||
        a.y + a.height + gap <= b.y || b.y + b.height + gap <= a.y);
    }
  }
  assert.equal(seen.size, sizes.length);
}

test("smart placement paginates, preserves every size and maintains outer cut clearances", () => {
  const sizes = Array.from({ length: 24 }, (_, i) => ({ width: 1 + (i % 7) * .1, height: .7 + (i % 6) * .2 }));
  const result = layoutStickerPix(sizes);
  assert(result.length > 1);
  assert.deepEqual(result, layoutStickerPix(sizes));
  checkLayout(sizes, result);
  const full = [{ width: STICKERPIX.width - 2 * STICKERPIX.inset, height: STICKERPIX.height - 2 * STICKERPIX.inset }];
  checkLayout(full, layoutStickerPix(full));
  const extra = layoutStickerPix([{ width: 1, height: 1, x: -100, y: -100, index: 99 }])[0][0];
  assert.equal(extra.index, 0); assert.equal(extra.x, STICKERPIX.inset);
  for (const bad of [[], [{ width: NaN, height: 1 }], [{ width: Infinity, height: 1 }], [{ width: -1, height: 1 }], [{ width: 7, height: 1 }]]) assert.throws(() => layoutStickerPix(bad));
});

test("quarter-turns save a sheet while preserving scale, borders and native cut positions", () => {
  const sizes = [{ width: 2.5, height: 3.5 }, { width: 2.5, height: 3.5 }];
  const sheets = layoutStickerPix(sizes);
  assert.equal(sheets.length, 1); // Unrotated: 7.08 inches high, exceeding 6.5329.
  assert(sheets[0].every(p => p.rotation === 90));
  checkLayout(sizes, sheets);
  const input = items(2).map(item => ({ ...item, width: 2.34, height: 3.34 }));
  const canvases = createStickerPixSheets("rotated", input, "user");
  assert.equal(canvases.length, 1);
  const report = validateStickerPix(decodeCanvas(encodeCanvas(canvases[0])));
  assert.equal(report.ok, true);
  assert(report.stickers.every(s => s.rotation === 90));
  // Transform artwork corners independently of the validator's bounds formula.
  for (const [index, sticker] of canvases[0].CanvasRootGraphic.GraphicContainer.Children.entries()) {
    const t = sticker.Transform, p = sheets[0][index], border = STICKERPIX.border;
    const corners = [[0, 0], [2.34, 0], [0, 3.34], [2.34, 3.34]]
      .map(([x, y]) => [t.A * x + t.C * y + t.E / 72, t.B * x + t.D * y + t.F / 72]);
    assert(Math.abs(Math.min(...corners.map(c => c[0])) - border - p.x) < 1e-7);
    assert(Math.abs(Math.min(...corners.map(c => c[1])) - border - p.y) < 1e-7);
    assert(Math.abs(Math.max(...corners.map(c => c[0])) + border - p.x - p.width) < 1e-7);
    assert(Math.abs(Math.max(...corners.map(c => c[1])) + border - p.y - p.height) < 1e-7);
  }
  const rotatedOnly = [{ width: 5, height: 2 }];
  checkLayout(rotatedOnly, layoutStickerPix(rotatedOnly));
});

test("mixed enlarged stickers use six sheets instead of the old seven-sheet layout", () => {
  const sizes = [[2.55, 2.21065], [2.3142, 2.55], [2.55, 2.38707], [2.55, 2.32059],
    [2.55, 1.79236], [2.55, 2.48806], [2.23464, 2.55], [2.55, 1.83445],
    [2.55, 1.85273], [2.50184, 2.55], [2.55, 2.3211], [2.55, 2.43679],
    [2.55, 2.38501], [2.55, 2.02155], [1.57563, 2.55], [2.55, 1.25065]]
    .map(([width, height]) => ({ width, height }));
  const sheets = layoutStickerPix(sizes);
  assert.equal(sheets.length, 6);
  checkLayout(sizes, sheets);
});

test("packing invariants hold for varied aspect ratios and multiple full sheets", () => {
  let seed = 4711;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let trial = 0; trial < 150; trial++) {
    const sizes = Array.from({ length: 1 + Math.floor(random() * 50) }, () => ({ width: .2 + random() * 3.3, height: .2 + random() * 6.2 }));
    checkLayout(sizes, layoutStickerPix(sizes));
  }
});

test("StickerPix native sheets contain independent kiss-cut stickers, correct intent and artboard", () => {
  const input = items(), before = structuredClone(input), sheets = createStickerPixSheets("Animals", input, "user");
  assert.equal(sheets.length, 2);
  assert.deepEqual(input, before);
  const names = [];
  for (const c of sheets) {
    assert.deepEqual(c.ProjectTypes, ["F459"]);
    assert.equal(c.Artboards.length, 1);
    const report = validateStickerPix(decodeCanvas(encodeCanvas(c)));
    assert.deepEqual(report.errors, []); assert.deepEqual(report.warnings, []);
    for (const s of c.CanvasRootGraphic.GraphicContainer.Children) {
      names.push(s.DisplayName);
      assert.equal(s.GraphicContainer.StickerizedGraphic.StickerType, 2);
      assert.equal(s.GraphicContainer.StickerizedGraphic.Border.Width, 5.76);
      assert.equal(s.GraphicContainer.StickerizedGraphic.CutInteriorShape, false);
    }
  }
  assert.equal(new Set(names).size, 12);
});

test("validation rejects Maker intents, A4, tiny artwork, unsupported transforms, overlap and missing border", () => {
  const base = createStickerPixSheets("Animals", items(2), "user")[0];
  base.Artboards[0].Path = "M 0.0,0.0 L 0.0,481.8888 L 272.124,481.8888 L 272.124,0.0 L 0.0,0.0 Z";
  assert.equal(validateStickerPix(base).ok, true);
  for (const mutate of [
    c => { c.ProjectTypes = []; },
    c => { c.ProjectTypes = ["F474"]; },
    c => { c.Artboards = []; },
    c => { c.Artboards[0].Path = "M0 0 L595 842 Z"; },
    c => { c.Artboards[0].Path = "M0 0 L272.124 481.8888 L0 481.8888 L272.124 0 Z"; },
    c => { c.CanvasRootGraphic.Transform.A = 2; },
    c => { const [a, b] = c.CanvasRootGraphic.GraphicContainer.Children; b.Transform = { ...a.Transform }; },
    c => { c.CanvasRootGraphic.GraphicContainer.Children[0].Transform.E = 0; },
    c => { c.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.StickerizedGraphic.Border.Width = 1; },
    c => { c.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.Children[0].Transform.A = .001; },
    c => { c.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.Children[0].Transform.B = .1; },
    c => { c.CanvasRootGraphic.GraphicContainer.Children[0].Visible = false; },
  ]) {
    const c = structuredClone(base); mutate(c); assert.equal(validateStickerPix(c).ok, false);
  }
  assert.throws(() => createStickerPixSheets("tiny", [{ ...items(1)[0], width: .1 }], "user"), /0.2 inches/);
});

test("resolution warnings are retained and do not masquerade as physical cut verification", () => {
  const item = items(1)[0];
  item.image.ImageRootGraphic.GraphicContainer.Children[0].LayerGraphic.LayerFill.FillBitmap.PrintMetaData.FillSize.Width = 100;
  const c = createStickerPixSheets("low resolution", [item], "user")[0];
  const report = validateStickerPix(c);
  assert.equal(report.ok, true);
  assert.match(report.warnings[0], /below 200 DPI/);
});

test("command-shaped SDK builds native files, checks them and refuses to replace existing output", async () => {
  const dir = await mkdtemp(join(process.cwd(), ".cricut-test-stickerpix-"));
  let requests = 0;
  const sdk = createCricutSDK({ getAuth: () => ({ accessToken: "test", userUuid: "user" }), fetch: async () => {
    requests++;
    return new Response(encodeNative("ImageBody", image()), { headers: { "Content-Type": IMAGE_MEDIA_TYPE } });
  } });
  try {
    const file = join(dir, "manifest.json"), destination = join(dir, "sheets");
    await writeFile(file, JSON.stringify({ name: "Animals", images: [{ name: "Fox", imageId: -12, imageUuid: "upload", width: 1.2, height: 1.5 }] }));
    const built = await sdk.stickers.build({ file, destination });
    assert.equal(requests, 1); assert.equal(built.sheets.length, 1);
    const saved = await readFile(built.sheets[0].file);
    assert.equal((await sdk.stickers.check({ file: built.sheets[0].file })).ok, true);
    await assert.rejects(sdk.stickers.build({ file, destination }), /EEXIST/);
    assert.deepEqual(await readFile(built.sheets[0].file), saved);
    const bad = decodeCanvas(saved); bad.ProjectTypes = [];
    await writeFile(join(dir, "bad.pb"), encodeCanvas(bad));
    await assert.rejects(sdk.stickers.check({ file: join(dir, "bad.pb") }), /F459/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("upright and locked placement constraints preserve positions without shrinking", () => {
  const sizes = [{ width: 2.5, height: 3.5, keepUpright: true }, { width: 2.5, height: 3.5, keepUpright: true }];
  const upright = layoutStickerPix(sizes); assert.equal(upright.length, 2); assert(upright.flat().every(x => x.rotation === 0));
  const locked = [{ width: 1, height: 1, locked: { sheet: 0, x: 1.2, y: 2.3 } }, ...Array.from({ length: 10 }, () => ({ width: .7, height: .8 }))];
  const layout = layoutStickerPix(locked); checkLayout(locked, layout);
  assert.deepEqual(layout[0].find(x => x.index === 0), { index: 0, x: 1.2, y: 2.3, width: 1, height: 1, rotation: 0 });
  assert.throws(() => layoutStickerPix([locked[0], locked[0]]), /Locked stickers overlap/);
  assert.throws(() => layoutStickerPix([{ width: 1, height: 1, keepUpright: true, locked: { sheet: 0, x: .08, y: .08, rotation: 90 } }]), /keepUpright/);
  assert.throws(() => layoutStickerPix([{ width: 1, height: 1, locked: { sheet: 0, x: 0, y: 0 } }]), /safe sheet/);
  assert.throws(() => layoutStickerPix([{ width: 1, height: 1, locked: { sheet: 2, x: .08, y: .08 } }]), /Invalid locked/);
});
