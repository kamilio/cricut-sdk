import { copyFileSync } from "node:fs";
import { build } from "esbuild";

copyFileSync("src/renderer.wasm", "dist/renderer.wasm");
// One worker entry avoids loading the protobuf module graph on every preview.
await build({ entryPoints: ["src/preview-thread.ts"], outfile: "dist/preview-thread.js",
  bundle: true, platform: "node", format: "esm", target: "node22",
  banner: { js: 'import { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);' } });
