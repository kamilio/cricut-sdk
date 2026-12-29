import { extname } from "node:path";
import { asMCPResult, defineCommand, defineGroup, S, type HandlerContext, type Group } from "toolcraft";
import { downloadAttachment } from "./attachments.js";
import type { Workspace } from "./workspace.js";

export interface McpServices {
  getWorkspace(sessionId?: string): Promise<{ sessionId: string; workspace: Workspace }>;
}

const path = S.String({ minLength: 1, description: "Absolute in-memory workspace path, such as /art.png" });
const sessionId = S.String({ description: "Workspace session ID returned by exec or import. Reuse it throughout one artwork task.", minLength: 1 });
const execParams = S.Object({ session_id: S.Optional(sessionId), command: S.String({ minLength: 1 }) });
const importParams = S.Object({ session_id: S.Optional(sessionId), file: S.Object({ download_url: S.String(), file_id: S.String(), mime_type: S.Optional(S.String()), file_name: S.Optional(S.String()) }), path });
const pathParams = S.Object({ session_id: sessionId, path });
const metadata = { securitySchemes: [{ type: "oauth2", scopes: ["mcp"] }] };
const mimeTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

export function createWorkspaceTools(): Group<McpServices> {
  return defineGroup<McpServices>({ name: "workspace", children: [
    defineCommand({ name: "exec", scope: ["mcp"], description: "Run Cricut CLI, ImageMagick, SVG tools and FFmpeg in your session’s persistent in-memory safe-bash workspace. Iterate on artwork and save it to Cricut. Can create, replace or delete cloud projects. Run cricut --help or compgen -c to discover commands.",
      params: execParams,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false }, _meta: metadata,
      handler: async ({ params, getWorkspace, signal }: HandlerContext<typeof execParams, undefined, McpServices>) => {
        const { sessionId, workspace } = await getWorkspace(params.session_id);
        try {
          const result = await workspace.exec(params.command, signal);
          return asMCPResult({ isError: result.exitCode !== 0, content: [{ type: "text", text: JSON.stringify({ session_id: sessionId, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }) }] });
        } catch (error) {
          return asMCPResult({ isError: true, content: [{ type: "text", text: JSON.stringify({ session_id: sessionId, error: error instanceof Error ? error.message : "Command failed" }) }] });
        }
      }
    }),
    defineCommand({ name: "import", scope: ["mcp"], description: "Copy a ChatGPT attachment into a new workspace file.",
      params: importParams,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: { ...metadata, "openai/fileParams": ["file"] },
      handler: async ({ params, getWorkspace, signal }: HandlerContext<typeof importParams, undefined, McpServices>) => {
        const bytes = await downloadAttachment(params.file.download_url, signal);
        const { sessionId, workspace } = await getWorkspace(params.session_id);
        await workspace.write(params.path, bytes);
        return { session_id: sessionId, path: params.path, bytes: bytes.length };
      }
    }),
    defineCommand({ name: "read", scope: ["mcp"], description: "Read a workspace text file or display a PNG/JPEG preview. Resize large previews with magick first.",
      params: pathParams, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true }, _meta: metadata,
      handler: async ({ params, getWorkspace }: HandlerContext<typeof pathParams, undefined, McpServices>) => {
        const { workspace } = await getWorkspace(params.session_id);
        const bytes = await workspace.read(params.path);
        const mimeType = mimeTypes[extname(params.path).toLowerCase()];
        if (mimeType === "image/png" || mimeType === "image/jpeg") {
          return asMCPResult({ content: [{ type: "image", mimeType, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") }] });
        }
        return asMCPResult({ content: [{ type: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }] });
      }
    })
  ] });
}
