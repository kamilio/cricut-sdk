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

export function createCricutSDK(options: CricutClientOptions = {}) {
  const commands = createRoot(new CricutCloudClient(options));
  return createSDK<typeof commands.__agentKitGroupTypeInfo>(commands);
}
