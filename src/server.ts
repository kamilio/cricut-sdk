import assert from "node:assert/strict";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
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
  const tools = createWorkspaceTools();
  const workspaces = new Map<string, Promise<Workspace>>();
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
  const getWorkspace: McpServices["getWorkspace"] = async requestedId => {
    const sessionId = requestedId ?? randomUUID();
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId), "Invalid workspace session ID");
    let workspace = workspaces.get(sessionId);
    if (!workspace) {
      const sessionDirectory = join(directory, "sessions", sessionId);
      workspace = (async () => {
        if (requestedId) {
          assert(await stat(sessionDirectory).then(info => info.isDirectory(), () => false), "Workspace session not found. Start with exec or import without session_id.");
        } else await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
        const instance = new Workspace(new CricutCloudClient({ getAuth: currentAuth, allowNativeHelper: false }));
        try { await loadCheckpoint(instance, join(sessionDirectory, "workspace.enc"), key); return instance; }
        catch (error) { await instance.dispose(); throw error; }
      })();
      workspaces.set(sessionId, workspace);
      void workspace.catch(() => { workspaces.delete(sessionId); });
    }
    return { sessionId, workspace: await workspace };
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
      return { getWorkspace };
    }
  } });
  const instructions = await readFile(new URL("../skills/cricut/SKILL.md", import.meta.url), "utf8");
  const server = await createHTTPMCPServer(tools, {
    name: "Private Cricut", version: "0.4.0", oauth, instructions,
    requestHandler(request, response) {
      if (closing) { response.writeHead(503, { "connection": "close" }); response.end("Server is stopping"); return true; }
      let finished!: () => void;
      const pending = new Promise<void>(resolve => { finished = resolve; });
      requests.add(pending);
      const done = () => { requests.delete(pending); finished(); response.off("finish", done); response.off("close", done); };
      response.once("finish", done);
      response.once("close", done);
      return false;
    }, errorReports: false,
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
      const failures: unknown[] = [];
      for (const [sessionId, workspace] of workspaces) {
        try {
          const instance = await workspace;
          try { await saveCheckpoint(instance, join(directory, "sessions", sessionId, "workspace.enc"), key); }
          finally { await instance.dispose(); }
        } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "Workspace shutdown failed");
    } finally { workspaces.clear(); storage.close(); }
  })();
  const onSignal = () => { void close().catch(() => { console.error("Shutdown checkpoint failed"); process.exitCode = 1; }); };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return { close, handle };
}
