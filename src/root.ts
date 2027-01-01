import { defineCommand, defineGroup, S, type HandlerFs } from "toolcraft";
import assert from "node:assert/strict";
import { basename, dirname, extname, join, isAbsolute } from "node:path";
import { authStatus, login, saveSession } from "./auth.js";
import { CricutCloudClient, projectUrl } from "./client.js";
import { apiMap } from "./api-map.js";
import { decodeCanvas, encodeCanvas, nativeType, nativeCompatibility, NATIVE_SCHEMA_VERSION } from "./native.js";
import type { Canvas } from "./types.js";
import { STICKERPIX, createStickerPixSheets, layoutStickerPix, replaceStickerPixImage, validateStickerPix } from "./stickerpix.js";
import { extractStickers, prepareStickers, saveStickers, MAX_STICKER_COPIES } from "./sticker-workflow.js";

const id = S.String({ minLength: 1 });
const file = S.String({ description: "Local file path", minLength: 1 });
const stickerOptions = {
  name: S.Optional(S.String({ minLength: 1 })),
  maxSize: S.Optional(S.Number({ exclusiveMinimum: 0.16, description: "Maximum outer cut side in inches, including the 0.16-inch border; default 1.2" })),
  quantity: S.Optional(S.Number({ jsonType: "integer", minimum: 1, maximum: MAX_STICKER_COPIES, description: "Copies per extracted design; default 1. Set individual manifest quantities to 0 to exclude designs" })),
  keepUpright: S.Optional(S.Boolean({ description: "Disable quarter-turn rotation; default false" })),
};
async function canvasFile(path: string, fs: HandlerFs): Promise<Canvas> {
  if (extname(path).toLowerCase() === ".json") return JSON.parse(await fs.readFile(path, "utf8"));
  assert(fs.readBytes, "The filesystem adapter must support binary reads");
  return decodeCanvas(await fs.readBytes(path));
}

export function createRoot(client = new CricutCloudClient()) {
  return defineGroup({ name: "cricut", description: "Cricut Design Space cloud projects and Print Then Cut artwork", children: [
    defineGroup({ name: "stickers", description: "Build and check StickerPix Print + Cut sheets without the desktop app", children: [
      defineCommand({ name: "extract", description: "Separate PNG artwork into preserved crops, a reusable manifest and numbered review sheets. No cloud writes", positional: ["file", "destination"],
        params: S.Object({ file, destination: file, ...stickerOptions }), handler: ({ params, fs, signal }) => extractStickers(fs, params.file, params.destination, params, signal) }),
      defineCommand({ name: "prepare", description: "Extract a PNG or resume a manifest, upload missing crops and contour-nest verified sheets and previews. Does not save cloud projects", positional: ["file", "destination"],
        params: S.Object({ file, destination: S.Optional(file), ...stickerOptions }), handler: ({ params, fs, signal }) => prepareStickers(client, fs, params.file, params.destination, params, signal) }),
      defineCommand({ name: "save", description: "Explicitly approve prepared previews, save and verify each cloud project, and return links. Resumes recorded receipts", positional: ["file"],
        params: S.Object({ file, approve: S.String({ minLength: 1, description: "Approval digest from prepare, supplied after reviewing extraction and sheet previews" }) }),
        handler: ({ params, fs, signal }) => saveStickers(client, fs, params.file, params.approve, signal) }),
      defineCommand({ name: "requirements", description: "Show verified StickerPix sheet limits and conservative placement clearances", params: S.Object({}), handler: async () => STICKERPIX }),
      defineCommand({ name: "layout", description: "Pack outer cut sizes in inches, trying quarter-turns and multiple arrangements without shrinking", positional: ["file"], params: S.Object({ file: S.String({ minLength: 1, description: 'JSON file containing an array: [{"name":"Sticker","width":1,"height":1.2}]. Sizes include the cut border, in inches.' }) }), handler: async ({ params, fs }) => layoutStickerPix(JSON.parse(await fs.readFile(params.file, "utf8"))) }),
      defineCommand({ name: "check", description: "Check native SDK StickerPix sheet geometry, borders, spacing and print resolution", positional: ["file"], params: S.Object({ file }), handler: async ({ params, fs }) => {
        return client.checkStickerPix(await canvasFile(params.file, fs));
      } }),
      defineCommand({ name: "nest", description: "Pack existing sheets by cut contours without resizing, verify clearance and write new local sheets and proofs", positional: ["file", "destination"], params: S.Object({ file, destination: file }), handler: async ({ params, fs }) => {
        const manifest = JSON.parse(await fs.readFile(params.file, "utf8"));
        assert(Array.isArray(manifest.sheets) && manifest.sheets.length && manifest.sheets.every((p: unknown) => typeof p === "string" && p.length), "Manifest needs native sheet file paths");
        assert(manifest.keepUpright === undefined || typeof manifest.keepUpright === "boolean", "keepUpright must be boolean");
        const canvases = [];
        for (const path of manifest.sheets) {
          const canvas = await canvasFile(isAbsolute(path) ? path : join(dirname(params.file), path), fs);
          canvases.push(canvas);
        }
        const result = await client.nestStickerPix(canvases, manifest.keepUpright ?? false);
        assert(fs.mkdir && fs.rm, "The filesystem adapter must support directories");
        await fs.mkdir(params.destination);
        try {
          const sheets = [];
          for (const [index, canvas] of result.canvases.entries()) {
            const path = join(params.destination, `sheet-${index + 1}.pb`), preview = join(params.destination, `sheet-${index + 1}.png`);
            await fs.writeFile(path, encodeCanvas(canvas), { flag: "wx" });
            await fs.writeFile(preview, result.previews[index], { flag: "wx" });
            sheets.push({ file: path, preview, report: result.reports[index] });
          }
          const { canvases: _, previews: __, reports: ___, artworkHashes: ____, ...summary } = result;
          return { ...summary, sheets };
        } catch (error) { await fs.rm(params.destination, { recursive: true }); throw error; }
      } }),
      defineCommand({ name: "preview", description: "Read print artwork and cut paths, reject mismatches and write a 300 DPI layout proof PNG; no printing or app automation", positional: ["file", "destination"], params: S.Object({ file, destination: file }), handler: async ({ params, fs }) => {
        const result = await client.previewStickerPix(await canvasFile(params.file, fs));
        assert(result.report.ok, result.report.errors.join("; "));
        await fs.writeFile(params.destination, result.png, { flag: "wx" });
        return { output: params.destination, ...result.report };
      } }),
      defineCommand({ name: "replace", description: "Replace one sticker by graphic ID, clear its old outline and save a new native file; largest outer side includes the border", positional: ["file", "destination"], params: S.Object({ file, destination: file,
        graphicId: id, imageId: S.Number({ jsonType: "integer" }), imageUuid: id, name: id,
        maxSize: S.Number({ exclusiveMinimum: 0, description: "Largest outer cut side in inches, including border" }) }), handler: async ({ params, fs }) => {
        const canvas = await canvasFile(params.file, fs), auth = await client.getAuth();
        assert(auth.userUuid, "The owning user UUID is required");
        const result = replaceStickerPixImage(canvas, params.graphicId, { name: params.name,
          image: await client.getImage(params.imageId, params.imageUuid), maxSize: params.maxSize }, auth.userUuid);
        await fs.writeFile(params.destination, encodeCanvas(result), { flag: "wx" });
        return { output: params.destination, ...validateStickerPix(result) };
      } }),
      defineCommand({ name: "build", description: "Build native sheets from a manifest of uploaded images into a new directory; does not save cloud projects or print", positional: ["file", "destination"], params: S.Object({ file: S.String({ minLength: 1, description: 'JSON manifest: {"name":"Sheet","images":[{"name":"Sticker","imageId":-123,"imageUuid":"upload-uuid","width":1,"height":1.2}]}. Artwork dimensions are in inches, before adding the cut border.' }), destination: file }), handler: async ({ params, fs }) => {
        const manifest = JSON.parse(await fs.readFile(params.file, "utf8"));
        assert(manifest && typeof manifest.name === "string" && manifest.name.trim() && Array.isArray(manifest.images) && manifest.images.length,
          'Manifest needs name and images: {"name":"Sheet","images":[{"name":"Sticker","imageId":-123,"imageUuid":"upload-uuid","width":1,"height":1.2}]}');
        assert(manifest.images.every((item: Record<string, unknown>) => item && Number.isSafeInteger(item.imageId) && item.imageId !== 0 && typeof item.imageUuid === "string" && item.imageUuid.trim()),
          "Each image needs imageId (nonzero integer) and imageUuid from images upload; use these field names, not id and uuid");
        // Validate sizes before network reads or creating output files.
        assert(manifest.images.every((item: import("./stickerpix.js").StickerLayoutItem) =>
          Number.isFinite(item.width) && item.width > 0 && Number.isFinite(item.height) && item.height > 0),
          "Each image needs positive finite width and height");
        layoutStickerPix(manifest.images.map((item: import("./stickerpix.js").StickerLayoutItem) => ({ ...item, width: item.width + 2 * STICKERPIX.border, height: item.height + 2 * STICKERPIX.border })));
        const auth = await client.getAuth();
        assert(auth.userUuid, "The owning user UUID is required");
        const items: import("./stickerpix.js").StickerPixItem[] = [];
        const downloads = new Map<string, number[]>();
        manifest.images.forEach((item: { imageId: number; imageUuid: string }, index: number) => {
          const reference = `${item.imageId}/${encodeURIComponent(item.imageUuid)}`;
          const indices = downloads.get(reference);
          if (indices) indices.push(index);
          else downloads.set(reference, [index]);
        });
        const pending = downloads.values();
        let failed = false;
        // Keep at most four native downloads in flight at once. Repeated
        // references share one read for this build; preserve manifest order.
        const work = Array.from({ length: Math.min(4, downloads.size) }, async () => {
          while (!failed) {
            const next = pending.next();
            if (next.done) return;
            const first = manifest.images[next.value[0]];
            const image = await client.getImage(first.imageId, first.imageUuid);
            for (const index of next.value) {
              const item = manifest.images[index];
              items[index] = { name: item.name, width: item.width, height: item.height, image, keepUpright: item.keepUpright, locked: item.locked };
            }
          }
        });
        const results = await Promise.allSettled(work.map(task => task.catch(error => { failed = true; throw error; })));
        for (const result of results) if (result.status === "rejected") throw result.reason;
        const canvases = createStickerPixSheets(manifest.name, items, auth.userUuid);
        assert(fs.mkdir && fs.rm, "The filesystem adapter must support directories");
        await fs.mkdir(params.destination);
        try {
          const sheets = [];
          for (const [index, canvas] of canvases.entries()) {
            const path = join(params.destination, `sheet-${index + 1}.pb`);
            await fs.writeFile(path, encodeCanvas(canvas), { flag: "wx" });
            sheets.push({ file: path, name: canvas.CanvasName, ...validateStickerPix(canvas) });
          }
          return { sheets };
        } catch (error) { await fs.rm(params.destination, { recursive: true }); throw error; }
      } }),
    ] }),
    defineGroup({ name: "api", description: "Inspect the discovered API and native schema", children: [
      defineCommand({ name: "map", description: "Show verified endpoints", params: S.Object({}), handler: async () => apiMap }),
      defineCommand({ name: "schema", description: "Show a native Protobuf message schema", positional: ["type"], params: S.Object({ type: S.String({ default: "CanvasBody" }) }), handler: async ({ params }) => ({ version: NATIVE_SCHEMA_VERSION, schema: nativeType(params.type).toJSON() }) })
    ] }),
    defineGroup({ name: "auth", description: "Sign in and inspect session status without exposing credentials", children: [
      defineCommand({ name: "login", description: "Import a private session JSON file, environment token or desktop session without browser automation", params: S.Object({ file: S.Optional(file) }), handler: async ({ params }) => {
        const auth = await login(params.file);
        await saveSession(auth);
        return { ...authStatus(auth), session: ".cricut-session.json", environmentTokenOverridesSession: Boolean(process.env.CRICUT_ACCESS_TOKEN) };
      } }),
      defineCommand({ name: "status", description: "Inspect the environment token, saved local session, or desktop session", params: S.Object({}), handler: async () => authStatus(await client.getAuth()) })
    ] }),
    defineGroup({ name: "canvases", description: "Read, save, and verify native canvases", children: [
      defineCommand({ name: "delete", description: "Delete the specified saved canvas", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => { await client.deleteCanvas(params.id); return { canvasId: params.id, deleted: true }; } }),
      defineCommand({ name: "list", description: "List a page of saved canvases", params: S.Object({ start: S.Optional(S.String()) }), handler: async ({ params }) => client.listCanvases(params.start) }),
      defineCommand({ name: "get", description: "Read a native canvas as JSON or save its binary", positional: ["id"], params: S.Object({ id, destination: S.Optional(file) }), handler: async ({ params, fs }) => { if (params.destination) { await fs.writeFile(params.destination, await client.getCanvasBytes(params.id), { flag: "wx" }); return { output: params.destination }; } return client.getCanvas(params.id); } }),
      defineCommand({ name: "create", description: "Create a new project from native JSON or Protobuf", positional: ["file"], params: S.Object({ file }), handler: async ({ params, fs }) => client.createCanvas(await canvasFile(params.file, fs)) }),
      defineCommand({ name: "update", description: "Reject stale edits using the original file, then verify the saved result; Cricut does not provide atomic updates", positional: ["id", "file"], params: S.Object({ id, file, expected: S.String({ minLength: 1, description: "Original native canvas file fetched before editing" }) }), handler: async ({ params, fs }) => client.updateCanvas(params.id, await canvasFile(params.file, fs), await canvasFile(params.expected, fs)) }),
      defineCommand({ name: "verify", description: "Compare a saved canvas with a local native file", positional: ["id", "file"], params: S.Object({ id, file }), handler: async ({ params, fs }) => client.verifyCanvas(params.id, await canvasFile(params.file, fs)) }),
      defineCommand({ name: "preview", description: "Set the canvas preview image", positional: ["id", "file"], params: S.Object({ id, file }), handler: async ({ params, fs }) => { assert(fs.readBytes, "The filesystem adapter must support binary reads"); await client.setPreview(params.id, new Blob([Uint8Array.from(await fs.readBytes(params.file))], { type: /\.jpe?g$/i.test(params.file) ? "image/jpeg" : "image/png" })); return { canvasId: params.id }; } })
    ] }),
    defineGroup({ name: "images", description: "Upload and inspect Print Then Cut artwork", children: [
      defineCommand({ name: "fill", description: "Download the exact print PNG referenced by native bitmap metadata into the filesystem", positional: ["destination"], params: S.Object({ destination: file,
        id: S.Number({ jsonType: "integer", description: "ImageSourceId from the native layer" }),
        uuid: S.String({ default: "", description: "ImageSourceUuid from the native layer, omitted for legacy images" }),
        fileName: S.String({ minLength: 1, description: "PrintMetaData.FileName from the native bitmap fill" }) }), handler: async ({ params, fs }) => {
        await fs.writeFile(params.destination, await client.getImageFill(params.id, params.uuid, params.fileName), { flag: "wx" });
        return { output: params.destination };
      } }),
      defineCommand({ name: "delete", description: "Remove an uploaded image from the library and delete its native file", params: S.Object({ id: S.Number({ jsonType: "integer", maximum: -1 }), uuid: id }), handler: async ({ params }) => { await client.deleteImage(params.id, params.uuid); return { imageId: params.id, deleted: true }; } }),
      defineCommand({ name: "upload", description: "Upload a PNG as a Print Then Cut image, preserving backgrounds and transparency", positional: ["file"], params: S.Object({ file, name: S.Optional(S.String()) }), handler: async ({ params, fs }) => {
        assert(fs.readBytes, "The filesystem adapter must support binary reads");
        return client.uploadImage(new Blob([Uint8Array.from(await fs.readBytes(params.file))], { type: "image/png" }), params.name || basename(params.file));
      } }),
      defineCommand({ name: "get", description: "Read uploaded native image data; negative image IDs are valid", params: S.Object({ id: S.Number({ jsonType: "integer" }), uuid: id, destination: S.Optional(file) }), handler: async ({ params, fs }) => { if (params.destination) { await fs.writeFile(params.destination, await client.getImageBytes(params.id, params.uuid), { flag: "wx" }); return { output: params.destination }; } return client.getImage(params.id, params.uuid); } })
    ] }),
    defineGroup({ name: "projects", description: "Look up saved projects and opening links", children: [
      defineCommand({ name: "delete", description: "Remove the specified project from My Stuff", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => { await client.deleteProject(params.id); return { projectId: params.id, deleted: true }; } }),
      defineCommand({ name: "get", description: "Get project details", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => client.getProject(params.id) }),
      defineCommand({ name: "identify", description: "Resolve a legacy canvas ID to its project", positional: ["canvasId"], params: S.Object({ canvasId: S.Number({ jsonType: "integer", minimum: 1 }) }), handler: async ({ params }) => { const projectId = await client.getProjectId(params.canvasId); return { projectId, url: projectUrl(projectId) }; } }),
      defineCommand({ name: "link", description: "Produce an opening link without launching the app", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => ({ url: projectUrl(params.id) }) })
    ] }),
    defineGroup({ name: "paths", description: "Encrypt or decode native Cricut paths with the portable in-process codec", children: [
      ...(["encrypt", "parse"] as const).map(operation => defineCommand({ name: operation, description: `${operation} a JSON array of path strings`, positional: ["file"], params: S.Object({ file, destination: S.Optional(file) }), handler: async ({ params, fs }) => {
        const paths = await client.cutPaths(JSON.parse(await fs.readFile(params.file, "utf8")), operation);
        if (params.destination) { await fs.writeFile(params.destination, JSON.stringify(paths, null, 2), { flag: "wx" }); return { output: params.destination }; }
        return paths;
      } }))
    ] }),
    defineGroup({ name: "native", description: "Convert native files locally without Design Space installed", children: [
      defineCommand({ name: "status", description: "Report native schema, installed helper version and direct-device support without launching the app", params: S.Object({}), handler: async () => nativeCompatibility() }),
      defineCommand({ name: "encode", description: "Encode canvas JSON as Cricut Protobuf", positional: ["file", "destination"], params: S.Object({ file, destination: file }), handler: async ({ params, fs }) => { await fs.writeFile(params.destination, encodeCanvas(JSON.parse(await fs.readFile(params.file, "utf8"))), { flag: "wx" }); return { output: params.destination }; } }),
      defineCommand({ name: "decode", description: "Decode native canvas Protobuf", positional: ["file"], params: S.Object({ file, destination: S.Optional(file) }), handler: async ({ params, fs }) => { assert(fs.readBytes, "The filesystem adapter must support binary reads"); const value = decodeCanvas(await fs.readBytes(params.file)); if (params.destination) { await fs.writeFile(params.destination, JSON.stringify(value, null, 2), { flag: "wx" }); return { output: params.destination }; } return value; } })
    ] })
  ] });
}
export const root = createRoot();
