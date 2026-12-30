import { parentPort, isMarkedAsUntransferable } from "node:worker_threads";
import { renderStickerPix, type StickerPixArtwork } from "./preview.js";
import type { PreviewMessage } from "./preview-worker.js";
import type { Canvas } from "./types.js";

parentPort!.once("message", ({ canvas, artwork }: { canvas: Canvas; artwork: StickerPixArtwork[] }) => {
  const started = performance.now();
  let outcome;
  try { outcome = { result: renderStickerPix(canvas, artwork) }; }
  catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    outcome = { error: { ...failure, name: failure.name, message: failure.message, stack: failure.stack } };
  }
  const message: PreviewMessage = { ...outcome, rendererDurationMs: performance.now() - started };
  const buffers = new Set<ArrayBuffer>();
  if ("result" in message) {
    for (const bytes of [message.result.png, ...message.result.footprints.map(footprint => footprint.data)]) {
      if (bytes.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(bytes.buffer)) buffers.add(bytes.buffer);
    }
  }
  parentPort!.postMessage(message, [...buffers]);
  parentPort!.close();
});
