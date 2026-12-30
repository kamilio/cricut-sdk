import assert from "node:assert/strict";
import test from "node:test";
import { PNG } from "pngjs";
import { Resvg } from "@resvg/resvg-js";
import { CricutCloudClient, createStickerPixSheets, graphicGroup, renderStickerPix, replaceStickerPixImage,
  validateStickerPix, encodeCanvas } from "../dist/index.js";

const rect = "M 20 20 L 180 20 L 180 280 L 20 280 Z";
function fixture(path = rect, count = 1, opacity = 1) {
  const png = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><path d="${path}" fill="red" opacity="${opacity}" fill-rule="evenodd"/></svg>`, { font: { loadSystemFonts: false } }).render().asPng();
  const image = { ImageRootGraphic: graphicGroup("image", [{ GraphicId: "source", Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from("encrypted"), LayerNativeSize: { Width: 200, Height: 300 },
      LayerImageDetails: [{ ImageSourceId: -123, ImageSourceUuid: "image-uuid" }],
      LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { ImageSourceUuid: "image-uuid",
        PrintMetaData: { FileName: "path.print.png", FillSize: { Width: 200, Height: 300 } } } } } }]) };
  const canvas = createStickerPixSheets("proof", Array.from({ length: count }, (_, i) => ({ name: `sticker-${i}`, image, width: .8, height: 1.2 })), "user")[0];
  const groups = canvas.CanvasRootGraphic.GraphicContainer.Children;
  return { image, canvas, png, artwork: groups.map(g => ({ graphicId: g.GraphicId, png, cutPath: path })) };
}

test("headless proof renders native placement, includes translucent artwork and fills interior holes", () => {
  const ring = `${rect} M 70 80 L 130 80 L 130 220 L 70 220 Z`;
  const f = fixture(ring, 1, .13), before = encodeCanvas(f.canvas);
  const result = renderStickerPix(f.canvas, f.artwork);
  assert.equal(result.report.ok, true);
  assert.equal(result.report.deviceJob, false); assert.equal(result.report.physicalCutVerified, false);
  assert.equal(result.report.checks[0].borderComponents, 1);
  assert(result.report.checks[0].artworkPathOverlap > .99);
  const page = PNG.sync.read(result.png);
  assert.equal(page.width, 1134); assert.equal(page.height, 2008);
  // Middle of the transparent hole is white, opaque sticker backing.
  const g = f.canvas.CanvasRootGraphic.GraphicContainer.Children[0];
  const x = Math.round((g.Transform.E / 72 + .4) * 300), y = Math.round((g.Transform.F / 72 + .6) * 300);
  assert.deepEqual([...page.data.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)], [255, 255, 255, 255]);
  assert.deepEqual(encodeCanvas(f.canvas), before);
});

test("proof catches old cut paths, stale border caches and disconnected sticker pieces", () => {
  const f = fixture();
  const stale = renderStickerPix(f.canvas, [{ ...f.artwork[0], cutPath: "M 0 0 L 200 0 L 200 300 L 0 300 Z" }]);
  assert.equal(stale.report.ok, false); assert.match(stale.report.errors.join(), /native cut path/);
  const cache = renderStickerPix(f.canvas, [{ ...f.artwork[0], cachedBorderPath: "M 0 0 L 10 0 L 10 10 L 0 10 Z" }]);
  assert.equal(cache.report.ok, false); assert.match(cache.report.errors.join(), /stored border/);
  const cachedPrint = renderStickerPix(f.canvas, [{ ...f.artwork[0], cachedPrintPath: "M 0 0 L 20 0 L 20 20 Z" }]);
  assert.match(cachedPrint.report.errors.join(), /stored print cut path is stale/);
  const separated = fixture("M 5 5 L 35 5 L 35 35 L 5 35 Z M 165 265 L 195 265 L 195 295 L 165 295 Z");
  const result = renderStickerPix(separated.canvas, separated.artwork);
  assert.equal(result.report.checks[0].borderComponents, 2);
  assert.match(result.report.errors.join(), /separate pieces/);
  // Rendering clips to the image viewport. Off-canvas paths must not pass just
  // because their clipped pixels match a completely opaque source image.
  const opaque = fixture("M 0 0 L 200 0 L 200 300 L 0 300 Z");
  const outside = renderStickerPix(opaque.canvas, [{ ...opaque.artwork[0], cutPath: "M -100 -100 L 400 -100 L 400 500 L -100 500 Z" }]);
  assert.equal(outside.report.ok, false); assert.match(outside.report.errors.join(), /exceeds native artwork bounds/);
  const offset = amount => renderStickerPix(opaque.canvas, [{ ...opaque.artwork[0], cutPath: `M ${amount} 0 L ${200 + amount} 0 L ${200 + amount} 300 L ${amount} 300 Z` }]);
  assert.equal(offset(2).report.ok, true); // Original Cricut trace origin retained.
  assert.match(offset(4).report.errors.join(), /exceeds native artwork bounds/);
});

test("preview fails closed on mismatched IDs, corrupt PNGs, injected SVG and unsupported fills", () => {
  const f = fixture();
  assert.throws(() => renderStickerPix(f.canvas, []), /exactly one/);
  assert.throws(() => renderStickerPix(f.canvas, [{ ...f.artwork[0], graphicId: "wrong" }]), /missing artwork/);
  assert.throws(() => renderStickerPix(f.canvas, [{ ...f.artwork[0], png: f.png.subarray(0, 30) }]));
  assert.throws(() => renderStickerPix(f.canvas, [{ ...f.artwork[0], cutPath: '"/><image href="https://example.com"/>' }]), /Invalid decoded/);
  const layer = f.canvas.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.Children[0].GraphicContainer.Children[0].LayerGraphic;
  layer.LayerFill.FillBitmap.FillBitmapAdjustment.A = 2;
  assert.throws(() => renderStickerPix(f.canvas, f.artwork), /adjusted bitmap/);
});

test("replacement preserves neighbors, outer position and border-inclusive maximum side; discards cache", () => {
  const f = fixture(rect, 2), groups = f.canvas.CanvasRootGraphic.GraphicContainer.Children;
  groups[0].GraphicContainer.StickerizedGraphic.Cache = { Layers: [], $unknowns: ["ogYDb2xk"] };
  const before = encodeCanvas(f.canvas), bounds = validateStickerPix(f.canvas).stickers[0];
  const result = replaceStickerPixImage(f.canvas, groups[0].GraphicId, { name: "new", image: f.image, maxSize: 1.2 }, "user");
  const actual = result.CanvasRootGraphic.GraphicContainer.Children;
  assert.deepEqual(actual[1], groups[1]); assert.notEqual(actual[0].GraphicId, groups[0].GraphicId);
  assert.deepEqual(actual[0].GraphicContainer.StickerizedGraphic.Cache, { Layers: [] });
  const p = validateStickerPix(result).stickers[0];
  assert(Math.abs(Math.max(p.width, p.height) - 1.2) < 1e-9);
  assert.equal(p.x, bounds.x); assert.equal(p.y, bounds.y);
  assert.deepEqual(encodeCanvas(f.canvas), before);
  assert.throws(() => replaceStickerPixImage(f.canvas, "missing", { name: "x", image: f.image, maxSize: 1 }, "user"), /not found/);
  for (const maxSize of [NaN, Infinity, 0, .16, 10]) assert.throws(() => replaceStickerPixImage(f.canvas, groups[0].GraphicId, { name: "x", image: f.image, maxSize }, "user"));
});

test("quarter-turn replacement anchors the rotated outer bounds and rejects collisions", () => {
  const f = fixture();
  const c = createStickerPixSheets("rotated", [0, 1].map(i => ({ name: String(i), image: f.image, width: 2.34, height: 3.34 })), "user")[0];
  const g = c.CanvasRootGraphic.GraphicContainer.Children[0], before = validateStickerPix(c).stickers[0];
  assert.equal(before.rotation, 90);
  const proof = renderStickerPix(c, c.CanvasRootGraphic.GraphicContainer.Children.map(g => ({ graphicId: g.GraphicId, png: f.png, cutPath: rect })));
  assert.equal(proof.report.ok, true);
  const pixels = PNG.sync.read(proof.png);
  // Independently apply the quarter-turn to the artwork center.
  const x = Math.round((g.Transform.E / 72 - 3.34 / 2) * 300);
  const y = Math.round((g.Transform.F / 72 + 2.34 / 2) * 300);
  assert.deepEqual([...pixels.data.subarray((y * pixels.width + x) * 4, (y * pixels.width + x) * 4 + 4)], [255, 0, 0, 255]);
  const result = replaceStickerPixImage(c, g.GraphicId, { name: "new", image: f.image, maxSize: 1.2 }, "user");
  const p = validateStickerPix(result).stickers[0];
  assert.equal(p.rotation, 90); assert(Math.abs(p.x - before.x) < 1e-9); assert.equal(p.y, before.y);
  const crowded = fixture(rect, 2);
  assert.throws(() => replaceStickerPixImage(crowded.canvas, crowded.artwork[0].graphicId,
    { name: "too big", image: crowded.image, maxSize: 2 }, "user"), /between cut bounds/);
});

test("bitmap downloads use the exact native reference and never send auth to the CDN", async () => {
  const f = fixture(), calls = [];
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: "secret" }), fetch: async (url, options) => {
    calls.push({ url: String(url), options });
    if (calls.length === 1) return Response.json({ layerFillUrl: "https://pyrope-a-imgservice.cricut.com/art.png" });
    return new Response(f.png, { headers: { "Content-Type": "image/png" } });
  } });
  assert.deepEqual(await client.getImageFill(-123, "image-uuid", "path.print.png"), new Uint8Array(f.png));
  assert(calls[0].url.endsWith("/canvas/v5/images/-123/image-uuid/layerfillUrl/path.print.png"));
  assert.equal(calls[0].options.headers.get("Authorization"), "Bearer secret");
  assert.equal(calls[1].options.headers, undefined); assert.equal(calls[1].options.redirect, "error");
  for (const url of ["https://evil.example/art.png", "http://cricut.com/art.png", "https://cricut.com.evil.example/art.png", "https://user:password@cricut.com/art.png"]) {
    let count = 0;
    const bad = new CricutCloudClient({ getAuth: () => ({ accessToken: "secret" }), fetch: async () => { count++; return Response.json({ layerFillUrl: url }); } });
    await assert.rejects(bad.getImageFill(-123, "uuid", "file.png"), /Cricut HTTPS CDN/); assert.equal(count, 1);
  }
});

test("client preview is read-only and rejects cached print artwork from another upload", async () => {
  const f = fixture(), calls = [];
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: "secret" }), fetch: async (url, options) => {
    calls.push({ url: String(url), options });
    return String(url).startsWith("https://apis.cricut.com") ? Response.json({ layerFillUrl: "https://pyrope-a-imgservice.cricut.com/art.png" }) : new Response(f.png, { headers: { "Content-Type": "image/png" } });
  } });
  client.cutPaths = async (paths, operation) => { assert.equal(operation, "parse"); return paths.map(() => rect); };
  assert.equal((await client.previewStickerPix(f.canvas)).report.ok, true);
  assert(calls.every(c => c.options.method === undefined));
  const g = f.canvas.CanvasRootGraphic.GraphicContainer.Children[0], image = g.GraphicContainer.Children[0];
  const print = structuredClone(image.GraphicContainer.Children[0]);
  print.Transform = structuredClone(image.Transform); print.LayerGraphic.LayerOutputType = 34;
  print.LayerGraphic.LayerFill.FillBitmap.ImageSourceUuid = "old-upload";
  g.GraphicContainer.StickerizedGraphic.Cache = { Layers: [{ Transform: { A: 1, D: 1 }, LayerGraphic: { LayerOutputType: 32, LayerFill: { FillType: 1, FillSolidColor: "#FFFFFF" } } }, print] };
  await assert.rejects(client.previewStickerPix(f.canvas), /stale cached print artwork/);
  print.LayerGraphic.LayerFill.FillBitmap.ImageSourceUuid = "image-uuid";
  print.LayerGraphic.LayerStroke = { StrokeType: 1, StrokeWidth: 10 };
  await assert.rejects(client.previewStickerPix(f.canvas), /cached stroke/);
});

test("missing cloud print assets identify the exact reference without substituting a preview", async () => {
  let requests=0, cancelled=false;
  const client=new CricutCloudClient({getAuth:()=>({accessToken:"secret"}),fetch:async()=>{
    if(++requests===1)return Response.json({layerFillUrl:"https://assets.cricut.com/missing.png"});
    return new Response(new ReadableStream({cancel(){cancelled=true}}),{status:400});
  }});
  await assert.rejects(client.getImageFill(-123,"image-uuid","path.print.png"),/print bitmap -123\/image-uuid\/path.print.png: HTTP 400/);
  assert.equal(requests,2);assert.equal(cancelled,true);
});

test("legacy bitmap references resolve their empty UUID using Design Space's empty GUID", async () => {
  const f=fixture();let path;
  const client=new CricutCloudClient({getAuth:()=>({accessToken:"secret"}),fetch:async url=>{
    if(new URL(url).hostname==="apis.cricut.com"){path=new URL(url).pathname;return Response.json({layerFillUrl:"https://assets.cricut.com/print.png"})}
    return new Response(f.png,{headers:{"content-type":"image/png"}});
  }});
  assert.deepEqual(await client.getImageFill(-123,"","OriginalImage.PNG"),new Uint8Array(f.png));
  assert.equal(path,"/canvas/v5/images/-123/00000000-0000-0000-0000-000000000000/layerfillUrl/OriginalImage.PNG");
});

test("preflight rejects incompatible intents, appearance and duplicate graphic identities", () => {
  for (const mutate of [
    f => { f.canvas.Artboards[0].Intent.FilterIds = ['F474']; },
    f => { f.canvas.Artboards[0].ProjectTypes = ['F474']; },
    f => { f.canvas.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.Children[0].GraphicContainer.Children[0].LayerGraphic.LayerFill.FillType = 1; },
    f => { f.canvas.CanvasRootGraphic.GraphicContainer.Children[0].GraphicContainer.Children[0].GraphicContainer.Children[0].LayerGraphic.LayerStroke = { StrokeType: 1, StrokeWidth: 40, StrokeColor: '#00FF00' }; },
    f => { f.canvas.CanvasRootGraphic.GraphicContainer.Children[0].GraphicId = f.canvas.CanvasRootGraphic.GraphicId; },
  ]) {
    const f = fixture(); mutate(f);
    assert.equal(validateStickerPix(f.canvas).ok, false);
    assert.throws(() => renderStickerPix(f.canvas, f.artwork));
  }
});

test("preflight checks actual PNG resolution rather than trusting claimed dimensions", () => {
  const f = fixture('M 0 0 L 200 0 L 200 300 L 0 300 Z');
  f.artwork[0].png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30"><rect width="20" height="30" fill="red"/></svg>', { font: { loadSystemFonts: false } }).render().asPng();
  const report = renderStickerPix(f.canvas, f.artwork).report;
  assert.equal(report.ok, false);
  assert.match(report.errors.join(), /dimensions differ/);
  assert.match(report.warnings.join(), /actual print resolution/);
});

test("open contours and small extra cached cut loops cannot hide behind pixel overlap", () => {
  const open = fixture('M 20 20 L 180 20 L 180 280 L 20 280');
  assert.throws(() => renderStickerPix(open.canvas, open.artwork), /closed with Z/);
  const f = fixture();
  // Accurate rounded rectangular offset for this fixture's 0.288 point/pixel scale.
  const r = 5.76, k = r * .5522847498307936, x = 51.84, y = 80.64;
  const border = `M ${r} 0 L ${x} 0 C ${x+k} 0 ${x+r} ${r-k} ${x+r} ${r} L ${x+r} ${y} C ${x+r} ${y+k} ${x+k} ${y+r} ${x} ${y+r} L ${r} ${y+r} C ${r-k} ${y+r} 0 ${y+k} 0 ${y} L 0 ${r} C 0 ${r-k} ${r-k} 0 ${r} 0 Z`;
  assert.equal(renderStickerPix(f.canvas, [{ ...f.artwork[0], cachedBorderPath: border }]).report.ok, true);
  assert.throws(() => renderStickerPix(f.canvas, [{ ...f.artwork[0], cachedBorderPath: border + ' M -4 -4 L -2 -4 L -2 -2 L -4 -2 Z' }]), /exactly one closed contour/);
  assert.throws(() => renderStickerPix(f.canvas, [{ ...f.artwork[0], cachedBorderPath: border.slice(0,-1) }]), /closed with Z/);
});

test("downloaded print PNGs still reject corrupt pixels and checksums", async () => {
  const f = fixture();
  const corrupt = Buffer.from(f.png);
  // Damage IDAT data while preserving its original checksum.
  let offset = 8;
  while (corrupt.toString('ascii', offset + 4, offset + 8) !== 'IDAT') offset += corrupt.readUInt32BE(offset) + 12;
  corrupt[offset + 8] ^= 1;
  for (const bytes of [corrupt, f.png.subarray(0, 30)]) {
    const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'secret' }), fetch: async url =>
      String(url).startsWith('https://apis.cricut.com') ? Response.json({ layerFillUrl: 'https://assets.cricut.com/art.png' }) :
        new Response(bytes, { headers: { 'Content-Type': 'image/png' } }) });
    await assert.rejects(client.getImageFill(-123, 'image-uuid', 'art.png'), /not a PNG with valid/);
    client.cutPaths = async paths => paths.map(() => rect);
    await assert.rejects(client.getStickerPixArtwork(f.canvas), /not a PNG with valid/);
    let expected;
    assert.throws(() => PNG.sync.read(bytes), error => { expected = error; return true; });
    await assert.rejects(client.previewStickerPix(f.canvas), error => error.name === expected.name && error.message === expected.message);
  }
});

test("non-PNG bitmap responses are cancelled before reading their body", async () => {
  let cancelled = false;
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'secret' }), fetch: async url =>
    String(url).startsWith('https://apis.cricut.com') ? Response.json({ layerFillUrl: 'https://assets.cricut.com/art.png' }) :
      new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'text/html' } }) });
  await assert.rejects(client.getImageFill(-123, 'image-uuid', 'art.png'), /Expected a PNG print bitmap/);
  assert.equal(cancelled, true);
});

test("preview honors custom bitmap providers without accessing the network", async () => {
  const f = fixture();
  let reads = 0;
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'secret' }), fetch: async () => assert.fail('Unexpected network request') });
  const provided = new Uint8Array(f.png);
  client.getImageFill = async () => { reads++; return provided; };
  client.cutPaths = async paths => paths.map(() => rect);
  const actual = await client.previewStickerPix(f.canvas);
  assert.equal(actual.report.ok, true);
  assert.deepEqual(actual.png, renderStickerPix(f.canvas, f.artwork).png);
  assert.equal(reads, 1);
  assert.deepEqual(provided, new Uint8Array(f.png));
  assert.equal((await client.previewStickerPix(f.canvas)).report.ok, true);
});
