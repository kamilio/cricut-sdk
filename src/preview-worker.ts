import { Worker, isMarkedAsUntransferable } from "node:worker_threads";
import { compiled } from "./renderer.js";
import { currentCall, writeTrace } from "./logging.js";
import type { renderStickerPix, StickerPixArtwork } from "./preview.js";
import type { extractStickerArtwork } from "./extract.js";
import type { nestStickerPixSheets } from "./nesting.js";
import type { Canvas } from "./types.js";

export type StickerJob = { operation: "preview"; canvas: Canvas; artwork: StickerPixArtwork[] } |
  { operation: "extract"; bytes: Uint8Array } |
  { operation: "nest"; canvases: Canvas[]; artwork: StickerPixArtwork[]; keepUpright: boolean };
export type PreviewMessage<T = ReturnType<typeof renderStickerPix>> = { rendererDurationMs: number } &
  ({ result: T } | { error: { name: string; message: string; stack?: string } & Record<string, unknown> });

/** Full owned Uint8Array inputs transfer to a fresh worker. Borrowed buffers stay intact. */
function run<T>(job: StickerJob, inputs: Uint8Array[]): Promise<T> {
  const callId = currentCall.getStore(), started = performance.now(), cpu = process.cpuUsage();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./preview-thread.cjs", import.meta.url), {
      execArgv: [], env: {}, stdout: true, stderr: true, workerData: compiled
    });
    worker.stdout.resume(); worker.stderr.resume();
    let message: PreviewMessage<T> | undefined, failure: unknown, failed = false;
    const fail = (error: unknown) => {
      if (!failed) { failed = true; failure = error; }
      void worker.terminate();
    };
    worker.on("message", value => { message = value as PreviewMessage<T>; });
    worker.on("error", fail);
    worker.on("exit", code => {
      const succeeded = !failed && code === 0 && message && "result" in message;
      // Workers share process CPU and RSS. These deltas include concurrent work.
      if (callId) writeTrace({ event: job.operation === "preview" ? "preview.render" : `stickers.${job.operation}`, callId, durationMs: performance.now() - started,
        rendererDurationMs: message?.rendererDurationMs, processCpuUsageMicros: process.cpuUsage(cpu),
        processPeakRssKiB: process.resourceUsage().maxRSS, processMemory: process.memoryUsage(),
        outcome: succeeded ? "success" : "error" });
      if (failed) reject(failure);
      else if (code !== 0 || !message) reject(new Error(`Preview renderer exited without a result (${code})`));
      else if ("error" in message) reject(Object.assign(new Error(message.error.message), message.error));
      else resolve(message.result);
    });
    try {
      const buffers = new Set<ArrayBuffer>(), borrowed = new Set<ArrayBuffer>();
      for (const png of inputs) {
        if (png.constructor === Uint8Array && png.buffer instanceof ArrayBuffer && png.byteOffset === 0 &&
          png.byteLength === png.buffer.byteLength && !isMarkedAsUntransferable(png.buffer)) buffers.add(png.buffer);
        else if (png.buffer instanceof ArrayBuffer) borrowed.add(png.buffer);
      }
      for (const buffer of borrowed) buffers.delete(buffer);
      worker.postMessage(job, [...buffers]);
    } catch (error) { fail(error); }
  });
}

export function renderStickerPixInWorker(canvas: Canvas, artwork: StickerPixArtwork[]): Promise<ReturnType<typeof renderStickerPix>> {
  return run<ReturnType<typeof renderStickerPix>>({ operation: "preview", canvas, artwork }, artwork.map(a => a.png)).then(result => {
    const png = result.png;
    result.png = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
    return result;
  });
}
export function extractStickerArtworkInWorker(bytes: Uint8Array): Promise<ReturnType<typeof extractStickerArtwork>> {
  return run({ operation: "extract", bytes }, [bytes]);
}
export function nestStickerPixInWorker(canvases: Canvas[], artwork: StickerPixArtwork[], keepUpright: boolean): Promise<ReturnType<typeof nestStickerPixSheets>> {
  return run<ReturnType<typeof nestStickerPixSheets>>({ operation: "nest", canvases, artwork, keepUpright }, artwork.map(a => a.png)).then(result => {
    result.previews = result.previews.map(png => Buffer.from(png.buffer, png.byteOffset, png.byteLength));
    return result;
  });
}
