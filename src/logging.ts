import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ToolcraftHTTPServer } from "toolcraft/http";

export function writeTrace(record: Record<string, unknown>): void {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...record }, (key, value) =>
    ["download_url", "access_token", "refresh_token", "authorization", "cookie"].includes(key.toLowerCase()) ? "[redacted]" : value);
  const directory = process.env.LOGS_DIRECTORY;
  if (!directory) { console.info(line); return; }
  try {
    // Open for each record so logrotate can rename the file without restarting the service.
    appendFileSync(join(directory, "trace.jsonl"), line + "\n", { mode: 0o600 });
  } catch {
    console.error("Trace logging failed. Check the service log directory and free disk space.");
  }
}

export function traceMcp(server: ToolcraftHTTPServer): void {
  const wrap = (handle: ToolcraftHTTPServer["handleMessage"]): ToolcraftHTTPServer["handleMessage"] => async (method, params, context) => {
    const callId = randomUUID(), started = performance.now();
    writeTrace({ event: "mcp.request", callId, requestId: context?.requestId, method, params });
    try {
      const response = await handle(method, params, context);
      writeTrace({ event: "mcp.response", callId, durationMs: performance.now() - started, response });
      return response;
    } catch (error) {
      writeTrace({ event: "mcp.error", callId, durationMs: performance.now() - started,
        error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error) });
      throw error;
    }
  };
  server.handleMessage = wrap(server.handleMessage.bind(server));
  const createSession = server.createMessageSession.bind(server);
  server.createMessageSession = listener => {
    const session = createSession(listener);
    session.handleMessage = wrap(session.handleMessage.bind(session));
    return session;
  };
}
