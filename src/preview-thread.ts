import { parentPort, isMarkedAsUntransferable } from "node:worker_threads";
import { renderStickerPix } from "./preview.js";
import { extractStickerArtwork } from "./extract.js";
import { nestStickerPixSheets } from "./nesting.js";
import type { PreviewMessage, StickerJob } from "./preview-worker.js";

parentPort!.once("message", (job: StickerJob) => {
  const started = performance.now();
  const output: Uint8Array[] = [];
  let outcome;
  try {
    if (job.operation === "extract") {
      const result = extractStickerArtwork(job.bytes);
      output.push(...result.images.map(image => image.png), ...result.contactSheets);
      outcome = { result };
    } else if (job.operation === "nest") {
      const result = nestStickerPixSheets(job.canvases, job.artwork, job.keepUpright);
      output.push(...result.previews);
      outcome = { result };
    } else {
      const result = renderStickerPix(job.canvas, job.artwork);
      output.push(result.png, ...result.footprints.map(footprint => footprint.data));
      outcome = { result };
    }
  }
  catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    outcome = { error: { ...failure, name: failure.name, message: failure.message, stack: failure.stack } };
  }
  const message: PreviewMessage<unknown> = { ...outcome, rendererDurationMs: performance.now() - started };
  const buffers = new Set<ArrayBuffer>();
  if ("result" in message) {
    for (const bytes of output) {
      if (bytes.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(bytes.buffer)) buffers.add(bytes.buffer);
    }
  }
  parentPort!.postMessage(message, [...buffers]);
  parentPort!.close();
});
