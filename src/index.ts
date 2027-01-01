import type { HandlerFs } from "toolcraft";
import { createSDK } from "toolcraft/sdk";
import { createRoot, root } from "./root.js";
import { CricutCloudClient, type CricutClientOptions } from "./client.js";
export { root, createRoot };
export * from "./client.js";
export * from "./auth.js";
export * from "./types.js";
export * from "./native.js";
export * from "./api-map.js";
export * from "./stickerpix.js";
export * from "./nesting.js";
export { renderStickerPix, type StickerPixArtwork } from "./preview.js";
export type { StickerManifest, StickerOptions } from "./sticker-workflow.js";

export function createCricutSDK(options: CricutClientOptions & { fs?: HandlerFs } = {}) {
  const commands = createRoot(new CricutCloudClient(options));
  return createSDK(commands, { fs: options.fs });
}
