import { createSDK } from "toolcraft/sdk";
import { createRoot, root } from "./root.js";
import { CricutCloudClient, type CricutClientOptions } from "./client.js";
export { root, createRoot };
export * from "./client.js";
export * from "./auth.js";
export * from "./types.js";
export * from "./native.js";
export * from "./api-map.js";

export function createCricutSDK(options: CricutClientOptions = {}) { return createSDK(createRoot(new CricutCloudClient(options))); }
