import { Worker, isMarkedAsUntransferable } from "node:worker_threads";
import { compiled } from "./renderer.js";
import { currentCall, writeTrace } from "./logging.js";
import type { renderStickerPix, StickerPixArtwork } from "./preview.js";
import type { Canvas } from "./types.js";

export type PreviewMessage = { rendererDurationMs: number } &
  ({ result: ReturnType<typeof renderStickerPix> } | { error: { name: string; message: string; stack?: string } & Record<string, unknown> });

/** Keep rendering off the host event loop. Full owned Uint8Array artwork buffers are transferred. */
export function renderStickerPixInWorker(canvas: Canvas, artwork: StickerPixArtwork[]): Promise<ReturnType<typeof renderStickerPix>> {
  const callId = currentCall.getStore(), started = performance.now(), cpu = process.cpuUsage();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./preview-thread.cjs", import.meta.url), {
      execArgv: [], env: {}, stdout: true, stderr: true, workerData: compiled
    });
    worker.stdout.resume(); worker.stderr.resume();
    let message: PreviewMessage | undefined, failure: unknown, failed = false;
    const fail = (error: unknown) => {
      if (!failed) { failed = true; failure = error; }
      void worker.terminate();
    };
    worker.on("message", value => { message = value as PreviewMessage; });
    worker.on("error", fail);
    worker.on("exit", code => {
      const succeeded = !failed && code === 0 && message && "result" in message;
      // Workers share process CPU and RSS. These deltas include concurrent work.
      if (callId) writeTrace({ event: "preview.render", callId, durationMs: performance.now() - started,
        rendererDurationMs: message?.rendererDurationMs, processCpuUsageMicros: process.cpuUsage(cpu),
        processPeakRssKiB: process.resourceUsage().maxRSS, processMemory: process.memoryUsage(),
        outcome: succeeded ? "success" : "error" });
      if (failed) reject(failure);
      else if (code !== 0 || !message) reject(new Error(`Preview renderer exited without a result (${code})`));
      else if ("error" in message) reject(Object.assign(new Error(message.error.message), message.error));
      else {
        const png = message.result.png;
        message.result.png = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
        resolve(message.result);
      }
    });
    try {
      const buffers = new Set<ArrayBuffer>();
      for (const { png } of artwork) {
        if (png.constructor === Uint8Array && png.buffer instanceof ArrayBuffer && png.byteOffset === 0 &&
          png.byteLength === png.buffer.byteLength && !isMarkedAsUntransferable(png.buffer)) buffers.add(png.buffer);
      }
      worker.postMessage({ canvas, artwork }, [...buffers]);
    } catch (error) { fail(error); }
  });
}
