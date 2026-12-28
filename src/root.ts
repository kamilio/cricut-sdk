import { defineCommand, defineGroup, S } from "toolcraft";
import { readFile, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { authStatus } from "./auth.js";
import { CricutCloudClient, projectUrl } from "./client.js";
import { apiMap } from "./api-map.js";
import { decodeCanvas, encodeCanvas, nativeType, NATIVE_SCHEMA_VERSION } from "./native.js";
import type { Canvas } from "./types.js";

const id = S.String({ minLength: 1 });
const file = S.String({ description: "Local file path", minLength: 1 });
const canvasFile = async (path: string): Promise<Canvas> => extname(path) === ".json" ? JSON.parse(await readFile(path, "utf8")) : decodeCanvas(await readFile(path));

export function createRoot(client = new CricutCloudClient()) {
  return defineGroup({ name: "cricut", description: "Cricut Design Space cloud projects and Print Then Cut artwork", children: [
    defineGroup({ name: "api", description: "Inspect the discovered API and native schema", children: [
      defineCommand({ name: "map", description: "Show verified endpoints", params: S.Object({}), handler: async () => apiMap }),
      defineCommand({ name: "schema", description: "Show a native Protobuf message schema", positional: ["type"], params: S.Object({ type: S.String({ default: "CanvasBody" }) }), handler: async ({ params }) => ({ version: NATIVE_SCHEMA_VERSION, schema: nativeType(params.type).toJSON() }) })
    ] }),
    defineGroup({ name: "auth", description: "Inspect session status without exposing credentials", children: [
      defineCommand({ name: "status", description: "Use CRICUT_ACCESS_TOKEN or the signed-in desktop session", params: S.Object({}), handler: async () => authStatus(await client.getAuth()) })
    ] }),
    defineGroup({ name: "canvases", description: "Read, save, and verify native canvases", children: [
      defineCommand({ name: "list", description: "List a page of saved canvases", params: S.Object({ start: S.Optional(S.String()) }), handler: async ({ params }) => client.listCanvases(params.start) }),
      defineCommand({ name: "get", description: "Read a native canvas as JSON or save its binary", positional: ["id"], params: S.Object({ id, output: S.Optional(file) }), handler: async ({ params }) => { if (params.output) { await writeFile(params.output, await client.getCanvasBytes(params.id)); return { output: params.output }; } return client.getCanvas(params.id); } }),
      defineCommand({ name: "create", description: "Create a new project from native JSON or Protobuf", positional: ["file"], params: S.Object({ file }), handler: async ({ params }) => client.createCanvas(await canvasFile(params.file)) }),
      defineCommand({ name: "update", description: "Replace the specified canvas with native JSON or Protobuf", positional: ["id", "file"], params: S.Object({ id, file }), handler: async ({ params }) => { await client.updateCanvas(params.id, await canvasFile(params.file)); return { canvasId: params.id }; } }),
      defineCommand({ name: "verify", description: "Compare a saved canvas with a local native file", positional: ["id", "file"], params: S.Object({ id, file }), handler: async ({ params }) => client.verifyCanvas(params.id, await canvasFile(params.file)) }),
      defineCommand({ name: "preview", description: "Set the canvas preview image", positional: ["id", "file"], params: S.Object({ id, file }), handler: async ({ params }) => { await client.setPreview(params.id, new Blob([await readFile(params.file)], { type: /\.jpe?g$/i.test(params.file) ? "image/jpeg" : "image/png" })); return { canvasId: params.id }; } })
    ] }),
    defineGroup({ name: "images", description: "Upload and inspect Print Then Cut artwork", children: [
      defineCommand({ name: "upload", description: "Upload a transparent PNG as a Print Then Cut image", positional: ["file"], params: S.Object({ file, name: S.Optional(S.String()) }), handler: async ({ params }) => client.uploadImage(new Blob([await readFile(params.file)], { type: "image/png" }), params.name || basename(params.file)) }),
      defineCommand({ name: "get", description: "Read uploaded native image data; negative image IDs are valid", params: S.Object({ id: S.Number({ jsonType: "integer" }), uuid: id, output: S.Optional(file) }), handler: async ({ params }) => { if (params.output) { await writeFile(params.output, await client.getImageBytes(params.id, params.uuid)); return { output: params.output }; } return client.getImage(params.id, params.uuid); } })
    ] }),
    defineGroup({ name: "projects", description: "Look up saved projects and opening links", children: [
      defineCommand({ name: "get", description: "Get project details", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => client.getProject(params.id) }),
      defineCommand({ name: "identify", description: "Resolve a legacy canvas ID to its project", positional: ["canvasId"], params: S.Object({ canvasId: S.Number({ jsonType: "integer", minimum: 1 }) }), handler: async ({ params }) => { const projectId = await client.getProjectId(params.canvasId); return { projectId, url: projectUrl(projectId) }; } }),
      defineCommand({ name: "link", description: "Produce an opening link without launching the app", positional: ["id"], params: S.Object({ id }), handler: async ({ params }) => ({ url: projectUrl(params.id) }) })
    ] }),
    defineGroup({ name: "native", description: "Convert native files locally without Design Space installed", children: [
      defineCommand({ name: "encode", description: "Encode canvas JSON as Cricut Protobuf", positional: ["file", "output"], params: S.Object({ file, output: file }), handler: async ({ params }) => { await writeFile(params.output, encodeCanvas(JSON.parse(await readFile(params.file, "utf8")))); return { output: params.output }; } }),
      defineCommand({ name: "decode", description: "Decode native canvas Protobuf", positional: ["file"], params: S.Object({ file, output: S.Optional(file) }), handler: async ({ params }) => { const value = decodeCanvas(await readFile(params.file)); if (params.output) { await writeFile(params.output, JSON.stringify(value, null, 2)); return { output: params.output }; } return value; } })
    ] })
  ] });
}
export const root = createRoot();
