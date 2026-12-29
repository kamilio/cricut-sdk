import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClassicLevel } from "classic-level";
import {
  CricutCloudClient, createCricutSDK, tokenAuth, authStatus, readDesktopSession,
  CricutHttpError, CANVAS_MEDIA_TYPE, IMAGE_MEDIA_TYPE, saveSession, resolveAuth, roundedCardPath, processCutPaths,
  createCanvas, placeImage, graphicGroup, encodeNative, decodeNative, encodeCanvas, decodeCanvas, projectUrl
} from "../dist/index.js";

const auth = { accessToken: "test-secret", userUuid: "fixture-user", expiresAt: Date.now() + 600_000 };
const image = { ImageRootGraphic: graphicGroup("Image", [{
  GraphicId: "source-layer", Visible: true, Transform: { A: 1, D: 1 }, NativeSize: { Width: 1000, Height: 1000 },
  LayerGraphic: { LayerOutputType: 3, LayerNativeSize: { Width: 1000, Height: 1000 }, LayerData: new Uint8Array([4, 9, 20]), LayerImageDetails: [{ ImageSourceId: -12, ImageSourceUuid: "image-uuid" }], LayerFill: { FillType: 2, FillBitmap: { FillBitmapType: 2 } } }
}]) };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==", "base64");
const placed = () => placeImage(image, { name: "Card", width: 2.5, height: 2.5, x: 1, y: 2 }, auth.userUuid);
const canvas = () => createCanvas("Memory", [graphicGroup("Fronts", [placed()]), graphicGroup("Backs", [placed()], false)]);
const json = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("native protocol preserves signed image IDs, binary data, and enum JSON", () => {
  const value = decodeNative("ImageBody", encodeNative("ImageBody", image));
  const layer = value.ImageRootGraphic.GraphicContainer.Children[0].LayerGraphic;
  assert.equal(layer.LayerImageDetails[0].ImageSourceId, -12);
  assert.deepEqual([...Buffer.from(layer.LayerData, "base64")], [4, 9, 20]);
  assert.deepEqual(encodeNative("ImageBody", JSON.parse(JSON.stringify(value))), encodeNative("ImageBody", value));
  assert.equal(decodeNative("LayerGraphic", encodeNative("LayerGraphic", { LayerOutputType: "PrintCut" })).LayerOutputType, 3);
  assert.equal(decodeCanvas(Buffer.from([0x22, 4, 0x54, 0x61, 0x63, 0x6f])).CanvasName, "Taco");
});

test("placement uses inches and independent identities without altering source artwork", () => {
  const before = encodeNative("ImageBody", image), a = placed(), b = placed();
  assert.equal(a.Transform.A * 1000, 180);
  assert.equal(a.Transform.D * 1000, 180);
  assert.equal(a.Transform.E, 72);
  assert.equal(a.Transform.F, 144);
  assert.notEqual(a.GraphicId, b.GraphicId);
  const layer = a.GraphicContainer.Children[0];
  assert.notEqual(layer.GraphicId, b.GraphicContainer.Children[0].GraphicId);
  assert.equal(layer.LayerGraphic.LayerImageDetails[0].UserUuid, auth.userUuid);
  assert.deepEqual(encodeNative("ImageBody", image), before);
  assert.throws(() => placeImage(image, { name: "Bad", width: 0, height: 2.5 }, auth.userUuid));
  assert.throws(() => placeImage(image, { name: "Bad", width: 2.5, height: 2.5 }, ""));
});

test("cloud saves and reads actual protobuf, preserving hidden backs", async () => {
  const calls = [], expected = canvas();
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === "POST") { assert.deepEqual(decodeCanvas(init.body), decodeCanvas(encodeCanvas(expected))); return json({ canvasId: "canvas", legacyCanvasId: 42 }); }
    return new Response(encodeCanvas(expected), { headers: { "Content-Type": CANVAS_MEDIA_TYPE } });
  } });
  assert.equal((await client.createCanvas(expected)).canvasId, "canvas");
  assert.deepEqual(await client.verifyCanvas("canvas", expected), { ok: true, canvasId: "canvas" });
  assert.equal((await client.getCanvas("canvas")).CanvasRootGraphic.GraphicContainer.Children[1].Visible, false);
  assert.equal(calls[0].init.headers.get("Content-Type"), "application/vnd.cricut.canvas-v5+protobuf");
  assert.equal(calls[0].init.headers.get("Authorization"), "Bearer test-secret");
  assert.equal(calls[0].init.redirect, "error");
  await assert.rejects(client.verifyCanvas("canvas", createCanvas("Different", [placed()])));
});

test("updates target the given ID and PNG upload preserves exact bytes", async () => {
  const original = canvas(), edited = structuredClone(original); edited.CanvasName = "edited";
  let stored = original;
  const requests = [], client = new CricutCloudClient({ getAuth: () => auth, fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    if (init.body instanceof FormData) {
      const file = init.body.get("image");
      assert.equal(file.name, "round.png"); assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
      assert.equal(init.headers.has("Content-Type"), false);
      return json({ image_id: -12, image_uuid: "image-uuid" });
    }
    if (!init.method) return new Response(encodeCanvas(stored), { headers: { "Content-Type": CANVAS_MEDIA_TYPE, ETag: '"revision"' } });
    if (init.headers.get("Content-Type") === CANVAS_MEDIA_TYPE) stored = decodeCanvas(init.body);
    return new Response(null, { status: 204 });
  } });
  await client.updateCanvas("only-this-canvas", edited, original);
  assert.ok(requests[1].url.includes("/only-this-canvas?saveReason=MANUAL_SAVE"));
  assert.equal(requests[1].init.method, "PUT"); assert.equal(requests[1].init.headers.get("If-Match"), '"revision"');
  assert.equal((await client.uploadImage(new Blob([png], { type: "image/png" }), "round.png")).image_id, -12);
  await client.setPreview("only-this-canvas", new Blob([png], { type: "image/png" }));
  assert.equal(requests.at(-1).init.headers.get("Content-Type"), "image/png");
});

test("project deletion targets only the requested project and propagates failures", async () => {
  const calls = [];
  const sdk = createCricutSDK({ getAuth: () => auth, fetch: async (url, init) => {
    calls.push({ url: String(url), method: init.method });
    return new Response(null, { status: calls.length === 1 ? 204 : 403 });
  } });
  assert.deepEqual(await sdk.projects.delete({ id: 'project/one' }), { projectId: 'project/one', deleted: true });
  assert.deepEqual(calls, [{ url: 'https://apis.cricut.com/projects/Projects/project%2Fone', method: 'DELETE' }]);
  await assert.rejects(sdk.projects.delete({ id: 'another' }), error => error instanceof CricutHttpError && error.status === 403);
});

test("read operations encode identifiers and retain negative image IDs", async () => {
  const calls = [], client = new CricutCloudClient({ getAuth: () => auth, fetch: async url => {
    const u = new URL(url); calls.push(u);
    if (u.pathname.includes("/images/")) return new Response(encodeNative("ImageBody", image), { headers: { "Content-Type": IMAGE_MEDIA_TYPE } });
    if (u.pathname.endsWith("/projectId")) return json({ id: "project-id" });
    if (u.pathname.startsWith("/projects/")) return json([{ title: "Memory" }]);
    return json({ canvases: [] });
  } });
  await client.getImage(-12, "id/with/slash");
  assert.ok(calls[0].pathname.endsWith("/-12/id%2Fwith%2Fslash"));
  await client.listCanvases("cursor&unexpected=1");
  assert.equal(calls[1].searchParams.size, 1);
  assert.equal(await client.getProjectId(42), "project-id");
  assert.equal((await client.getProject("project-id")).title, "Memory");
});

test("credentials cannot follow arbitrary origins or redirects and errors omit tokens", async () => {
  let requests = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => { requests++; return new Response("private response", { status: 403 }); } });
  for (const endpoint of ["https://example.com", "//example.com", "/\\example.com"]) await assert.rejects(client.request(endpoint));
  assert.equal(requests, 0);
  await assert.rejects(client.getCanvas("test"), error => error.message.includes("403") && !error.message.includes(auth.accessToken) && !error.message.includes("private response"));
  const expired = new CricutCloudClient({ getAuth: () => ({ ...auth, expiresAt: 1 }), fetch: async () => { requests++; return json({}); } });
  await assert.rejects(expired.getCanvas("test"), /expired/);
  assert.equal(requests, 1);
});

test("auth status never includes token material", () => {
  const token = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: 1, "https://apis.cricut.com/claims/cricut-user-guid": "user" })).toString("base64url")}.signature`;
  const parsed = tokenAuth(token);
  assert.equal(parsed.userUuid, "user");
  assert.deepEqual(authStatus(parsed), { authenticated: true, expired: true, expiresAt: "1970-01-01T00:00:01.000Z" });
  assert.ok(!JSON.stringify(authStatus(parsed)).includes("signature"));
});

test("desktop session reader uses a copy and supports Chromium value encodings", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".cricut-test-auth-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [prefix, encoding] of [[1, "utf8"], [0, "utf16le"]]) {
    const path = join(directory, String(prefix), "Local Storage", "leveldb");
    await mkdir(path, { recursive: true });
    const db = new ClassicLevel(path, { keyEncoding: "buffer", valueEncoding: "buffer" });
    await db.put(Buffer.from("_file://\0\x01@@auth0spajs@@::client::https://apis.cricut.com/public::openid"), Buffer.concat([Buffer.from([prefix]), Buffer.from(JSON.stringify({ body: { access_token: "fixture-token" } }), encoding)]));
    const expiredToken = `e30.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.signature`;
    await db.put(Buffer.from("_file://\0\x01@@auth0spajs@@::z-client::https://apis.cricut.com/public::openid"), Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({ body: { access_token: expiredToken } }))]));
    await db.put(Buffer.from("_file://\0\x01@@auth0spajs@@::zz-client::https://apis.cricut.com/public::openid"), Buffer.from([9, 1, 2]));
    await db.close();
    assert.equal((await readDesktopSession(join(directory, String(prefix)))).accessToken, "fixture-token");
  }
});

test("Toolcraft SDK uses the injected client and exposes the same command tree", async () => {
  let calls = 0;
  const sdk = createCricutSDK({ getAuth: () => auth, fetch: async () => { calls++; return json({ canvases: [] }); } });
  assert.deepEqual(await sdk.canvases.list({}), { canvases: [] });
  assert.equal(calls, 1);
  assert.ok((await sdk.api.map({})).operations.some(x => x.name === "uploadImage"));
  assert.equal((await sdk.projects.link({ id: "project-id" })).url, projectUrl("project-id"));
  assert.ok(!JSON.stringify(await sdk.auth.status({})).includes("test-secret"));
});

test("CLI discovery and native conversion run without an account or installed app", async t => {
  const cli = new URL("../dist/cli.js", import.meta.url);
  const help = execFileSync(process.execPath, [cli.pathname, "--help"], { encoding: "utf8" });
  assert.ok(help.includes("canvases") && help.includes("native") && help.includes("projects"));
  const directory = await mkdtemp(join(process.cwd(), ".cricut-test-cli-test-")), input = join(directory, "canvas.json"), output = join(directory, "canvas.pb");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = canvas();
  await writeFile(input, JSON.stringify(decodeCanvas(encodeCanvas(original))));
  execFileSync(process.execPath, [cli.pathname, "native", "encode", input, output]);
  assert.deepEqual(decodeCanvas(await readFile(output)), decodeCanvas(encodeCanvas(original)));
});

test("installed CLI symlinks execute and report the package version", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".cricut-test-bin-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "cricut");
  await symlink(new URL("../dist/cli.js", import.meta.url), executable);
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(execFileSync(process.execPath, [executable, "--version"], { encoding: "utf8", timeout: 60000 }).trim(), version);
  const result = execFileSync(process.execPath, [executable, "projects", "link", "installed", "--output", "json"], { encoding: "utf8", timeout: 60000 });
  assert.equal(JSON.parse(result).url, projectUrl("installed"));
});

test("native JSON rejects lossy coercion and preserves unknown wire fields and 64-bit integers", () => {
  for (const [type, value] of [
    ["Matrix", { A: NaN }], ["Matrix", { A: Infinity }], ["Matrix", { A: "oops" }],
    ["CanvasBody", { CanvasName: "sample", MisspelledField: true }],
    ["CanvasBody", { constructor: 1 }], ["CanvasBody", { toString: 1 }],
    ["LayerGraphic", { LayerOutputType: "Typo" }],
    ["CanvasBody", { $unknowns: ["IgFB"] }], ["CanvasBody", { $unknowns: ["ogYFAg=="] }], ["Graphic", { Visible: "false" }],
    ["ImageSource", { ImageSourceId: 1.5 }], ["LayerGraphic", { LayerData: "not base64!" }],
    ["google_protobuf_UInt64Value", { value: "18446744073709551616" }],
    ["google_protobuf_Int64Value", { value: Number.MAX_SAFE_INTEGER + 1 }],
  ]) assert.throws(() => encodeNative(type, value), undefined, type);
  for (const [type, value] of [["google_protobuf_UInt64Value", "18446744073709551615"], ["google_protobuf_Int64Value", "-9223372036854775808"]]) {
    assert.equal(decodeNative(type, encodeNative(type, { value })).value, value);
  }
  assert.equal(decodeNative("LayerGraphic", encodeNative("LayerGraphic", { LayerOutputType: 900 })).LayerOutputType, 900);
  const historical = Buffer.alloc(9); historical[0] = 33; historical.writeDoubleLE(2.5, 1);
  assert.deepEqual(encodeNative("LayerStroke", JSON.parse(JSON.stringify(decodeNative("LayerStroke", historical)))), historical);
  const future = Uint8Array.from([0x22, 1, 65, 0xa2, 0x06, 1, 66]);
  assert.deepEqual(encodeCanvas(JSON.parse(JSON.stringify(decodeCanvas(future)))), Buffer.from(future));
  const child = [...encodeNative("Graphic", { GraphicId: "g" }), 0xa2, 0x06, 1, 66];
  const nested = Uint8Array.from([0x1a, child.length, ...child]);
  assert.deepEqual(encodeCanvas(JSON.parse(JSON.stringify(decodeCanvas(nested)))), Buffer.from(nested));
});

test("placement rejects nonfinite coordinates and preserves source transforms", () => {
  for (const x of [NaN, Infinity, 1e308, "2"]) assert.throws(() => placeImage(image, { name: "Bad", width: 2, height: 2, x }, auth.userUuid));
  for (const size of [NaN, Infinity, -1, 0]) assert.throws(() => roundedCardPath(size, 1));
  const duplicate = placed();
  assert.throws(() => encodeCanvas(createCanvas("Duplicate", [duplicate, duplicate])), /unique/);
  const shifted = structuredClone(image);
  shifted.ImageRootGraphic.GraphicContainer.Children[0].Transform = { A: 1, D: 1, E: 10, F: 20 };
  assert.throws(() => placeImage(shifted, { name: "Unexpected transform", width: 2, height: 2 }, auth.userUuid));
});

test("auth rejects malformed claims without echoing token material", () => {
  for (const claims of [null, [], { exp: "tomorrow" }, { exp: -1 }, { exp: "secret-expiry" }]) {
    const token = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    assert.throws(() => tokenAuth(token), error => !error.message.includes(token) && !error.message.includes("secret-expiry"));
  }
  for (const token of [" ", "Bearer secret", "one.two", "e30.c2VjcmV0.signature"]) {
    assert.throws(() => tokenAuth(token), error => !token.trim() || !error.message.includes(token));
  }
});

test("resource IDs cannot become path traversal or empty resource requests", async () => {
  let requests = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => { requests++; return json({}); } });
  for (const id of ["", ".", "..", "  "]) {
    await assert.rejects(client.getCanvas(id));
    await assert.rejects(client.updateCanvas(id, canvas()));
  }
  await assert.rejects(client.getImage(1.5, "image"));
  await assert.rejects(client.getProjectId(-1));
  assert.equal(requests, 0);
});

test("HTTP failures expose status and retry guidance without retrying writes or echoing response bodies", async () => {
  let requests = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => {
    requests++;
    return new Response("private-server-body", { status: 429, headers: { "Retry-After": "5" } });
  } });
  await assert.rejects(client.createCanvas(canvas()), error => error instanceof CricutHttpError &&
    error.status === 429 && error.retryAfter === "5" && !error.message.includes("private-server-body"));
  assert.equal(requests, 1);
});

test("native downloads reject HTML and mislabeled images before returning data", async () => {
  let requests = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => { requests++; return new Response("<html>login</html>", { headers: { "Content-Type": "text/html" } }); } });
  await assert.rejects(client.getCanvasBytes("canvas"), /content type/);
  await assert.rejects(client.getImageBytes(-1, "image"), /content type/);
  assert.equal(requests, 2);
  await assert.rejects(client.uploadImage(new Blob(["not-png"], { type: "image/png" }), "bad"), /not a PNG/);
  await assert.rejects(client.setPreview("canvas", new Blob(["not-jpeg"], { type: "image/jpeg" })), /not a JPEG/);
  assert.equal(requests, 2);
});

test("sticker uploads reject corrupt, truncated, empty and invalid-dimension PNGs before any cloud write", async () => {
  let requests = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => { requests++; return json({}); } });
  const corrupt = Buffer.from(png); corrupt[corrupt.indexOf('IDAT') + 4] ^= 1;
  const oversized = Buffer.from(png); oversized.writeUInt32BE(100000, 16); oversized.writeUInt32BE(100000, 20);
  const empty = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');
  await assert.rejects(client.uploadImage(new Blob([empty], { type: 'image/png' }), 'empty.png'), /fully transparent/);
  await assert.rejects(client.uploadImage(new Blob([oversized], { type: 'image/png' }), 'large.png'), /pixel data|checksums/);
  for (const bytes of [png.subarray(0, 33), png.subarray(0, png.length - 12), corrupt]) {
    await assert.rejects(client.uploadImage(new Blob([bytes], { type: 'image/png' }), 'sticker.png'));
  }
  await assert.rejects(client.setPreview('canvas', new Blob([corrupt], { type: 'image/png' })));
  assert.equal(requests, 0);
});

test("sticker PNG validation retains faint alpha and grayscale pixels without changing uploaded bytes", async () => {
  // Pillow fixtures: alpha=1, grayscale, grayscale+alpha, palette alpha, RGB color key and 16-bit gray.
  const samples = [png, ...[
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgBAAABgACpSjotQAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGMIaAAAASMA0Y5uPFsAAAAASUVORK5CYII=',
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAQMAAADO7O3JAAAABlBMVEX/AAAA/wDSh+9xAAAAAXRSTlMAQObYZgAAAApJREFUeJxjcAAAAEIAQSk39O8AAAAASUVORK5CYII=',
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAABnRSTlMAAAAAAABupgeRAAAAD0lEQVR4nGNgYGD4z8AAAAMEAQBsRbQRAAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABEAAAAABq7kcWAAAAC0lEQVR4nGNoYAAAAQMAgT5MxZMAAAAASUVORK5CYII=',
  ].map(value => Buffer.from(value, 'base64'))];
  for (const bytes of samples) {
    const client = new CricutCloudClient({ getAuth: () => auth, fetch: async (_url, init) => {
      assert.deepEqual(Buffer.from(await init.body.get('image').arrayBuffer()), bytes);
      return json({ image_id: -12, image_uuid: 'image' });
    } });
    assert.equal((await client.uploadImage(new Blob([bytes], { type: 'image/png' }), 'sticker.png')).image_id, -12);
  }
});

test("a sticker sheet preserves print mode, non-square dimensions, holes and attached positions", () => {
  const original = structuredClone(image);
  const layer = original.ImageRootGraphic.GraphicContainer.Children[0].LayerGraphic;
  layer.LayerNativeSize = { Width: 900, Height: 600 };
  layer.LayerContourDetails = { ContourCount: 4, ContourClosedCount: 4, ContourActiveFlags: [15] };
  const before = encodeNative('ImageBody', original);
  const a = placeImage(original, { name: 'First sticker', width: 3, height: 2, x: 0.5, y: 1 }, auth.userUuid);
  const b = placeImage(original, { name: 'Second sticker', width: 1.5, height: 1, x: 4, y: 1 }, auth.userUuid);
  const sheet = graphicGroup('Attached stickers', [a, b]);
  delete sheet.GraphicContainer.GraphicGroup;
  sheet.GraphicContainer.AttachedGraphic = {};
  const decoded = decodeCanvas(encodeCanvas(createCanvas('Sticker sheet', [sheet])));
  const attached = decoded.CanvasRootGraphic.GraphicContainer.Children[0];
  assert.ok(attached.GraphicContainer.AttachedGraphic);
  const [first, second] = attached.GraphicContainer.Children;
  assert.equal(first.Transform.A * 900, 3 * 72);
  assert.equal(first.Transform.D * 600, 2 * 72);
  assert.equal(second.Transform.E - first.Transform.E, 3.5 * 72);
  assert.equal(second.Transform.F, first.Transform.F);
  for (const graphic of [first, second]) {
    const actual = graphic.GraphicContainer.Children[0].LayerGraphic;
    assert.equal(actual.LayerOutputType, 3);
    assert.deepEqual(actual.LayerContourDetails.ContourActiveFlags, [15]);
    assert.deepEqual(Buffer.from(actual.LayerData, 'base64'), Buffer.from(layer.LayerData));
  }
  assert.notEqual(first.GraphicId, second.GraphicId);
  assert.notEqual(first.GraphicContainer.Children[0].GraphicId, second.GraphicContainer.Children[0].GraphicId);
  assert.deepEqual(encodeNative('ImageBody', original), before);
});

test("placement preserves the upload's bitmap coordinate system when cut and print sizes differ", () => {
  const source = structuredClone(image);
  const layer = source.ImageRootGraphic.GraphicContainer.Children[0].LayerGraphic;
  layer.LayerNativeSize = { Width: 900, Height: 600 };
  const bitmap = layer.LayerFill.FillBitmap;
  bitmap.PrintMetaData = { FileName: 'path.print.png', FillSize: { Width: 1200, Height: 1000 } };
  bitmap.FillBitmapToLayerNativeSize = null;
  bitmap.FillBitmapAdjustment = { A: 1, B: 0, C: 0, D: 1, E: -30, F: -50 };
  const place = () => placeImage(source, { name: 'Sticker', width: 3, height: 2 }, auth.userUuid)
    .GraphicContainer.Children[0].LayerGraphic.LayerFill.FillBitmap;
  const actual = place();
  assert.equal(actual.FillBitmapToLayerNativeSize, null);
  assert.deepEqual(actual.PrintMetaData, bitmap.PrintMetaData);
  assert.deepEqual(actual.FillBitmapAdjustment, bitmap.FillBitmapAdjustment);
  bitmap.FillBitmapToLayerNativeSize = { Width: 1200, Height: 1000 };
  assert.deepEqual(place().FillBitmapToLayerNativeSize, bitmap.FillBitmapToLayerNativeSize);
});

test("local session persistence is private and malformed sessions fail without exposing contents", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".cricut-test-session-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authModule = new URL('../dist/auth.js', import.meta.url).href;
  const script = `import {saveSession,resolveAuth} from ${JSON.stringify(authModule)}; await saveSession({accessToken:'fixture-secret'}); const auth=await resolveAuth(); if(auth.accessToken!=='fixture-secret')throw Error('wrong session');`;
  execFileSync(process.execPath, ['--input-type=module','-e',script], { cwd:directory, env:{...process.env,CRICUT_ACCESS_TOKEN:''}, timeout:10000 });
  const {stat} = await import('node:fs/promises');
  assert.equal((await stat(join(directory,'.cricut-session.json'))).mode & 0o777, 0o600);
  await writeFile(join(directory,'.cricut-session.json'),'private-malformed-session');
  const bad = `import {resolveAuth} from ${JSON.stringify(authModule)};try{await resolveAuth();process.exitCode=1}catch(e){if(e.message.includes('private-malformed-session'))process.exitCode=1;}`;
  execFileSync(process.execPath, ['--input-type=module','-e',bad], { cwd:directory, env:{...process.env,CRICUT_ACCESS_TOKEN:''}, timeout:10000 });
});

test("CLI JSON output is parseable and exports never replace the input", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".cricut-test-cli-json-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = new URL('../dist/cli.js', import.meta.url).pathname;
  const result=execFileSync(process.execPath,[cli,'projects','link','project-id','--output','json'],{encoding:'utf8',timeout:60000});
  assert.equal(JSON.parse(result).url,projectUrl('project-id'));
  const input=join(directory,'canvas.pb'),original=encodeCanvas(canvas());
  await writeFile(input,original);
  assert.throws(()=>execFileSync(process.execPath,[cli,'native','decode',input,'--destination',input,'--output','json'],{stdio:'pipe',timeout:60000}));
  assert.deepEqual(await readFile(input),original);
});

test("image deletion removes both the library entry and native upload, and rejects catalog IDs", async () => {
  const calls=[];
  const client=new CricutCloudClient({getAuth:()=>auth,fetch:async(url,init)=>{calls.push({url:String(url),method:init.method||'GET'});return calls.length===1?json(true):new Response(null,{status:204})}});
  await assert.rejects(client.deleteImage(5,'image'));
  await assert.rejects(client.deleteImage(-5,''));
  assert.equal(calls.length,0);
  await client.deleteImage(-5,'image');
  assert.deepEqual(calls,[{url:'https://apis.cricut.com/content/Images/removemy?imageId=-5',method:'GET'},{url:'https://apis.cricut.com/imageupload/v1/Images/user/-5/image',method:'DELETE'}]);
});

test("HTTP deadlines cover stalled response bodies and cancellation is respected", async t => {
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  const server=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':CANVAS_MEDIA_TYPE});res.flushHeaders()});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const client=new CricutCloudClient({timeoutMs:100,getAuth:()=>auth,fetch:(_url,init)=>fetch(`http://127.0.0.1:${server.address().port}/`,init)});
  await assert.rejects(client.getCanvasBytes('test'));
  const controller=new AbortController();controller.abort();
  await assert.rejects(client.request('/canvas/v5/canvases',{signal:controller.signal}));
});

test("native helper rejects truncated frames, service errors and missing path results", async t => {
  if(process.platform==='win32')return;
  const directory=await mkdtemp(join(process.cwd(),'.cricut-test-helper-'));
  const original=process.env.CRICUT_PATH_OPERATION;
  const responseOriginal=process.env.CRICUT_TEST_RESPONSE;
  t.after(async()=>{
    if(original===undefined)delete process.env.CRICUT_PATH_OPERATION;else process.env.CRICUT_PATH_OPERATION=original;
    if(responseOriginal===undefined)delete process.env.CRICUT_TEST_RESPONSE;else process.env.CRICUT_TEST_RESPONSE=responseOriginal;
    await rm(directory,{recursive:true,force:true});
  });
  const executable=join(directory,'helper.mjs');
  await writeFile(executable,'#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>process.stdout.write(Buffer.from(process.env.CRICUT_TEST_RESPONSE,"hex")));\n',{mode:0o700});
  process.env.CRICUT_PATH_OPERATION=executable;
  const error=Buffer.from('private-helper-error');
  const payload=Buffer.concat([Buffer.from([42,error.length]),error]);
  const frame=Buffer.alloc(4);frame.writeUInt32LE(payload.length);
  for(const bytes of [Buffer.alloc(0),Buffer.from([5,0,0,0]),Buffer.alloc(4),Buffer.concat([frame,payload])]){
    process.env.CRICUT_TEST_RESPONSE=bytes.toString('hex');
    assert.throws(()=>processCutPaths(['M0 0L1 1'],{},'encrypt'),e=>!e.message.includes('private-helper-error'));
  }
});

test("guarded updates reject stale baselines and verify the server response after saving", async () => {
  const original = canvas(), edited = structuredClone(original), newer = structuredClone(original);
  edited.CanvasName = 'our edit'; newer.CanvasName = 'someone else';
  let stored = newer, writes = 0, dropWrite = false;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async (_url, init) => {
    if (init.method === 'PUT') { writes++; if (!dropWrite) stored = decodeCanvas(init.body); return new Response(null, { status: 204 }); }
    return new Response(encodeCanvas(stored), { headers: { 'Content-Type': CANVAS_MEDIA_TYPE } });
  } });
  await assert.rejects(client.updateCanvas('canvas', edited, original), /changed since/); assert.equal(writes, 0);
  await assert.rejects(client.updateCanvas('canvas', edited), /original canvas/); assert.equal(writes, 0);
  stored = original; dropWrite = true;
  await assert.rejects(client.updateCanvas('canvas', edited, original), /differs from/); assert.equal(writes, 1);
  dropWrite = false; stored = original;
  assert.deepEqual(await client.updateCanvas('canvas', edited, original), { canvasId: 'canvas', verified: true, atomic: false });
});

test("preview uploads decode complete JPEGs before any network write", async () => {
  const { default: jpeg } = await import('jpeg-js'); let writes = 0;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => { writes++; return new Response(null, { status: 204 }); } });
  for (const bytes of [Buffer.from([255,216,255,224]), Buffer.from([255,216,255,224,255,217])]) {
    await assert.rejects(client.setPreview('canvas', new Blob([bytes], { type: 'image/jpeg' })), /complete JPEG/);
  }
  assert.equal(writes, 0);
  const jpg = jpeg.encode({ width: 2, height: 2, data: Buffer.alloc(16, 255) }).data;
  await assert.rejects(client.setPreview('canvas', new Blob([jpg.subarray(0,-2)], { type: 'image/jpeg' })), /complete JPEG/);
  await client.setPreview('canvas', new Blob([jpg], { type: 'image/jpeg' })); assert.equal(writes, 1);
});
