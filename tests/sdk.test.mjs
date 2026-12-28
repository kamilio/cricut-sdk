import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClassicLevel } from "classic-level";
import {
  CricutCloudClient, createCricutSDK, tokenAuth, authStatus, readDesktopSession,
  createCanvas, placeImage, graphicGroup, encodeNative, decodeNative, encodeCanvas, decodeCanvas, projectUrl
} from "../dist/index.js";

const auth = { accessToken: "test-secret", userUuid: "fixture-user", expiresAt: Date.now() + 600_000 };
const image = { ImageRootGraphic: graphicGroup("Image", [{
  GraphicId: "source-layer", Visible: true, Transform: { A: 1, D: 1 }, NativeSize: { Width: 1000, Height: 1000 },
  LayerGraphic: { LayerOutputType: 3, LayerNativeSize: { Width: 1000, Height: 1000 }, LayerData: new Uint8Array([4, 9, 20]), LayerImageDetails: [{ ImageSourceId: -12, ImageSourceUuid: "image-uuid" }], LayerFill: { FillBitmap: { FillBitmapType: 2 } } }
}]) };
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
    return new Response(encodeCanvas(expected));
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
  const requests = [], client = new CricutCloudClient({ getAuth: () => auth, fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    if (init.body instanceof FormData) {
      const file = init.body.get("image");
      assert.equal(file.name, "round.png");
      assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);
      assert.equal(init.headers.has("Content-Type"), false);
      return json({ image_id: -12, image_uuid: "image-uuid" });
    }
    return new Response(null, { status: 204 });
  } });
  await client.updateCanvas("only-this-canvas", canvas());
  assert.ok(requests[0].url.includes("/only-this-canvas?saveReason=MANUAL_SAVE"));
  assert.equal(requests[0].init.method, "PUT");
  assert.equal((await client.uploadImage(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "round.png")).image_id, -12);
  await client.setPreview("only-this-canvas", new Blob(["png"], { type: "image/png" }));
  assert.equal(requests[2].init.headers.get("Content-Type"), "image/png");
});

test("read operations encode identifiers and retain negative image IDs", async () => {
  const calls = [], client = new CricutCloudClient({ getAuth: () => auth, fetch: async url => {
    const u = new URL(url); calls.push(u);
    if (u.pathname.includes("/images/")) return new Response(encodeNative("ImageBody", image));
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

test("desktop session reader uses a copy and supports Chromium value encodings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cricut-auth-test-"));
  for (const [prefix, encoding] of [[1, "utf8"], [0, "utf16le"]]) {
    const path = join(directory, String(prefix), "Local Storage", "leveldb");
    await mkdir(path, { recursive: true });
    const db = new ClassicLevel(path, { keyEncoding: "buffer", valueEncoding: "buffer" });
    await db.put(Buffer.from("_file://\0\x01@@auth0spajs@@::client::https://apis.cricut.com/public::openid"), Buffer.concat([Buffer.from([prefix]), Buffer.from(JSON.stringify({ body: { access_token: "fixture-token" } }), encoding)]));
    await db.close();
    assert.equal((await readDesktopSession(join(directory, String(prefix)))).accessToken, "fixture-token");
  }
  await rm(directory, { recursive: true });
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

test("CLI discovery and native conversion run without an account or installed app", async () => {
  const cli = new URL("../dist/cli.js", import.meta.url);
  const help = execFileSync(process.execPath, [cli.pathname, "--help"], { encoding: "utf8" });
  assert.ok(help.includes("canvases") && help.includes("native") && help.includes("projects"));
  const directory = await mkdtemp(join(tmpdir(), "cricut-cli-test-")), input = join(directory, "canvas.json"), output = join(directory, "canvas.pb");
  const original = canvas();
  await writeFile(input, JSON.stringify(decodeCanvas(encodeCanvas(original))));
  execFileSync(process.execPath, [cli.pathname, "native", "encode", input, output]);
  assert.deepEqual(decodeCanvas(await readFile(output)), decodeCanvas(encodeCanvas(original)));
  await rm(directory, { recursive: true });
});
