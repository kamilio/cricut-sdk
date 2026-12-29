import assert from "node:assert/strict";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHTTPMCPServer, type ToolcraftHTTPServerHandle } from "toolcraft/http";
import { hostedOAuth, HostedOAuthLoginError } from "toolcraft/http/hosted-oauth";
import { SQLiteHostedOAuthStorage } from "toolcraft/http/sqlite";
import { CricutCloudClient } from "./client.js";
import { refreshAuth } from "./auth.js";
import { createWorkspaceTools, type McpServices } from "./mcp.js";
import type { CricutAuth } from "./types.js";
import { Workspace } from "./workspace.js";
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.js";

export type StoredAccount = { accountId: string; auth?: CricutAuth };
export const OWNER_RECORD = "cricut-owner";

export async function startServer(): Promise<{ close(): Promise<void>; handle: ToolcraftHTTPServerHandle }> {
  const publicUrl = process.env.PUBLIC_URL;
  assert(publicUrl, "PUBLIC_URL is required");
  const key = Buffer.from(process.env.OAUTH_STORAGE_KEY ?? "", "base64");
  const connectionHash = Buffer.from(process.env.CONNECTION_KEY_SHA256 ?? "", "hex");
  assert(key.length === 32 && connectionHash.length === 32, "Configure OAuth storage and private connection keys");
  const directory = process.env.DATA_DIR ?? "/data";
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const storage = new SQLiteHostedOAuthStorage<StoredAccount>({ filename: join(directory, "oauth.sqlite"), key });
  const tools = createWorkspaceTools(publicUrl);
  const checkpoint = join(directory, "workspace.enc");
  let workspace: Promise<Workspace> | undefined;
  let closing: Promise<void> | undefined;
  const requests = new Set<Promise<void>>();
  const currentAuth = async (): Promise<CricutAuth> => {
    const record = await storage.credentials.update(OWNER_RECORD, async current => {
      assert(current.auth, "Cricut account has not been provisioned");
      const auth = current.auth.expiresAt === undefined || current.auth.expiresAt <= Date.now() + 60_000 ? await refreshAuth(current.auth) : current.auth;
      assert(auth.userUuid === current.accountId, "Cricut account identity changed");
      return { accountId: current.accountId, auth };
    });
    return record.auth!;
  };
  const oauth = hostedOAuth<StoredAccount, McpServices>({ publicUrl, storage, provider: {
    name: "Cricut",
    login: { fields: [{ name: "connectionKey", label: "Private connection key", type: "password" }] },
    async connect(fields) {
      const candidate = createHash("sha256").update(fields.connectionKey ?? "").digest();
      if (!timingSafeEqual(candidate, connectionHash)) throw new HostedOAuthLoginError("Invalid private connection key");
      const record = await storage.credentials.get(OWNER_RECORD);
      if (!record?.auth) throw new HostedOAuthLoginError("The owner must provision the Cricut account first");
      return { accountId: record.accountId, credential: { accountId: record.accountId } };
    },
    async services({ credentials }) {
      const [link, owner] = await Promise.all([credentials.read(), storage.credentials.get(OWNER_RECORD)]);
      assert(owner?.auth && link.accountId === owner.accountId, "This connection is not authorized for the Cricut owner");
      workspace ??= (async () => {
        const instance = new Workspace(new CricutCloudClient({ getAuth: currentAuth, allowNativeHelper: false }));
        try { await loadCheckpoint(instance, checkpoint, key); return instance; }
        catch (error) { await instance.dispose(); throw error; }
      })();
      return { workspace: await workspace };
    }
  } });
  const instructions = await readFile(new URL("../skills/cricut/SKILL.md", import.meta.url), "utf8");
  const server = await createHTTPMCPServer(tools.root, {
    name: "Private Cricut", version: "0.4.0", oauth, instructions,
    requestHandler(request, response) {
      if (closing) { response.writeHead(503, { "connection": "close" }); response.end("Server is stopping"); return true; }
      let finished!: () => void;
      const pending = new Promise<void>(resolve => { finished = resolve; });
      requests.add(pending);
      const done = () => { requests.delete(pending); finished(); response.off("finish", done); response.off("close", done); };
      response.once("finish", done);
      response.once("close", done);
      return tools.requestHandler?.(request, response) ?? false;
    }, errorReports: false,
    maxRequestBytes: 64 * 1024, maxResponseBytes: 6 * 1024 * 1024,
    maxConcurrentToolCalls: 1, maxQueuedToolCalls: 8, toolCallTimeoutMs: 65_000,
    allowedHosts: [new URL(publicUrl).host, "localhost", "127.0.0.1"]
  });
  const skill = { uri: "skill://cricut/SKILL.md", frontmatter: { name: "cricut", description: "Prepare artwork and manage private Cricut projects" }, resources: "dynamic" as const };
  server.skills({ list: () => ({ skills: [skill] }), get: () => ({ skill }), readDirectory: () => ({ resources: [{ uri: skill.uri, name: "SKILL.md", mimeType: "text/markdown" }] }) });
  server.resource({ uri: skill.uri, name: "Cricut skill", mimeType: "text/markdown" }, () => ({ contents: [{ uri: skill.uri, mimeType: "text/markdown", text: instructions }] }));
  const handle = await server.listenHttp({ hostname: process.env.HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 8080) });
  const cleanup = setInterval(() => {
    void storage.cleanup().catch(() => console.error("OAuth cleanup failed"));
  }, 60_000);
  cleanup.unref();
  const close = (): Promise<void> => closing ??= (async () => {
    clearInterval(cleanup);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await Promise.all(requests);
    await handle.close();
    try {
      if (workspace) {
        const instance = await workspace;
        try { await saveCheckpoint(instance, checkpoint, key); }
        finally { await instance.dispose(); }
      }
    } finally { tools.clear(); storage.close(); }
  })();
  const onSignal = () => { void close().catch(() => { console.error("Shutdown checkpoint failed"); process.exitCode = 1; }); };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return { close, handle };
}
