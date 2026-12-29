import { randomBytes } from "node:crypto";
import { basename, extname } from "node:path";
import { asMCPResult, defineCommand, defineGroup, S, type HandlerContext, type Group } from "toolcraft";
import type { RunHTTPMCPOptions } from "toolcraft/http";
import { downloadAttachment } from "./attachments.js";
import type { Workspace } from "./workspace.js";

export interface McpServices {
  workspace: Workspace;
}

const path = S.String({ minLength: 1, description: "Absolute in-memory workspace path, such as /art.png" });
const execParams = S.Object({ command: S.String({ minLength: 1, maxLength: 32768 }) });
const importParams = S.Object({ file: S.Object({ download_url: S.String(), file_id: S.String(), mime_type: S.Optional(S.String()), file_name: S.Optional(S.String()) }), path });
const pathParams = S.Object({ path });
const metadata = { securitySchemes: [{ type: "oauth2", scopes: ["mcp"] }] };
const mimeTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".pdf": "application/pdf", ".pb": "application/vnd.cricut.canvas-v5+protobuf" };

export function createWorkspaceTools(publicUrl: string): { root: Group<McpServices>; requestHandler: RunHTTPMCPOptions["requestHandler"]; clear(): void } {
  const artifacts = new Map<string, { bytes: Uint8Array; name: string; mime: string; expires: number; timer: ReturnType<typeof setTimeout> }>();
  const cleanup = () => { for (const [key, value] of artifacts) if (value.expires <= Date.now()) { clearTimeout(value.timer); artifacts.delete(key); } };
  const root = defineGroup<McpServices>({ name: "workspace", children: [
    defineCommand({ name: "exec", scope: ["mcp"], description: "Run bounded safe-bash commands with Cricut CLI and ImageMagick in your persistent in-memory workspace. Can create, replace or delete Cricut cloud projects. Run cricut --help for commands.",
      params: execParams,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false }, _meta: metadata,
      handler: async ({ params, workspace, signal }: HandlerContext<typeof execParams, undefined, McpServices>) => {
        const result = await workspace.exec(params.command, signal);
        return asMCPResult({ isError: result.exitCode !== 0, content: [{ type: "text", text: JSON.stringify({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }) }] });
      }
    }),
    defineCommand({ name: "import", scope: ["mcp"], description: "Copy a ChatGPT attachment into a new workspace file, up to 20 MiB.",
      params: importParams,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: { ...metadata, "openai/fileParams": ["file"] },
      handler: async ({ params, workspace, signal }: HandlerContext<typeof importParams, undefined, McpServices>) => {
        const bytes = await downloadAttachment(params.file.download_url, signal);
        await workspace.write(params.path, bytes);
        return { path: params.path, bytes: bytes.length };
      }
    }),
    defineCommand({ name: "read", scope: ["mcp"], description: "Read a workspace text file or display a PNG/JPEG preview. Resize large previews with magick first.",
      params: pathParams, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true }, _meta: metadata,
      handler: async ({ params, workspace }: HandlerContext<typeof pathParams, undefined, McpServices>) => {
        const bytes = await workspace.read(params.path);
        const mimeType = mimeTypes[extname(params.path).toLowerCase()];
        if (mimeType === "image/png" || mimeType === "image/jpeg") {
          if (bytes.length > 4 * 1024 * 1024) throw new Error("Preview exceeds 4 MiB. Resize it with magick first.");
          return asMCPResult({ content: [{ type: "image", mimeType, data: Buffer.from(bytes).toString("base64") }] });
        }
        if (bytes.length > 128 * 1024) throw new Error("Text exceeds 128 KiB. Use head or jq in workspace exec, or export the file.");
        return asMCPResult({ content: [{ type: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }] });
      }
    }),
    defineCommand({ name: "export", scope: ["mcp"], description: "Create a private, unguessable download link for a workspace file. Anyone holding the link can download it for 10 minutes.",
      params: pathParams, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: false }, _meta: metadata,
      handler: async ({ params, workspace }: HandlerContext<typeof pathParams, undefined, McpServices>) => {
        cleanup();
        const bytes = await workspace.read(params.path);
        const retained = [...artifacts.values()].reduce((sum, file) => sum + file.bytes.length, 0);
        if (artifacts.size >= 16 || retained + bytes.length > 64 * 1024 * 1024) throw new Error("Download quota reached. Existing links expire within 10 minutes.");
        const token = randomBytes(32).toString("base64url");
        const name = basename(params.path);
        const mime = mimeTypes[extname(name).toLowerCase()] ?? "application/octet-stream";
        const expires = Date.now() + 10 * 60_000;
        const timer = setTimeout(() => artifacts.delete(token), 10 * 60_000);
        timer.unref();
        artifacts.set(token, { bytes, name, mime, expires, timer });
        const uri = new URL(`/files/${token}`, publicUrl).href;
        return asMCPResult({ content: [{ type: "text", text: JSON.stringify({ name, download_url: uri, expiresAt: new Date(expires).toISOString() }) }, { type: "resource_link", uri, name, mimeType: mime, size: bytes.length }] });
      }
    })
  ] });
  const requestHandler: RunHTTPMCPOptions["requestHandler"] = (request, response) => {
    const url = new URL(request.url ?? "/", publicUrl);
    if (!url.pathname.startsWith("/files/")) return false;
    cleanup();
    const artifact = artifacts.get(url.pathname.slice(7));
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("content-security-policy", "default-src 'none'; sandbox");
    if (request.method !== "GET" || !artifact) { response.writeHead(404); response.end(); return true; }
    response.writeHead(200, { "content-type": artifact.mime, "content-length": artifact.bytes.length,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name).replaceAll("'", "%27")}` });
    response.end(artifact.bytes);
    return true;
  };
  return { root, requestHandler, clear: () => { for (const artifact of artifacts.values()) clearTimeout(artifact.timer); artifacts.clear(); } };
}
