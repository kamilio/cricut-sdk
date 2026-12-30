import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Middleware } from "@poe-platform/safe-bash";
import type { ToolcraftHTTPServer } from "toolcraft/http";

export const currentCall = new AsyncLocalStorage<string>();

// These are process measurements, not exclusive attribution to one concurrent call.
function measurements(cpu: NodeJS.CpuUsage) {
  return { processMemory: process.memoryUsage(), processCpuUsageMicros: process.cpuUsage(cpu),
    processPeakRssKiB: process.resourceUsage().maxRSS };
}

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
    const callId = randomUUID(), started = performance.now(), cpu = process.cpuUsage();
    writeTrace({ event: "mcp.request", callId, requestId: context?.requestId, method, params,
      processMemory: process.memoryUsage(), processPeakRssKiB: process.resourceUsage().maxRSS });
    try {
      const response = await currentCall.run(callId, () => handle(method, params, context));
      writeTrace({ event: "mcp.response", callId, durationMs: performance.now() - started, ...measurements(cpu), response });
      return response;
    } catch (error) {
      writeTrace({ event: "mcp.error", callId, durationMs: performance.now() - started, ...measurements(cpu),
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

/** Time registered shell commands within an MCP call, including commands inside loops. */
export const traceCommand: Middleware = async (context, next) => {
  const callId = currentCall.getStore();
  if (!callId) return next();
  const commandId = randomUUID(), started = performance.now(), cpu = process.cpuUsage();
  writeTrace({ event: "shell.command.start", callId, commandId, command: context.command, args: context.args, cwd: context.cwd });
  try {
    const result = await next();
    writeTrace({ event: "shell.command.end", callId, commandId, durationMs: performance.now() - started,
      ...measurements(cpu), exitCode: result.exitCode });
    return result;
  } catch (error) {
    writeTrace({ event: "shell.command.error", callId, commandId, durationMs: performance.now() - started,
      ...measurements(cpu), error: error instanceof Error ? { name: error.name, message: error.message } : String(error) });
    throw error;
  }
};
