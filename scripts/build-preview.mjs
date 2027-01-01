import { copyFileSync } from "node:fs";
import { build } from "esbuild";

copyFileSync("src/renderer.wasm", "dist/renderer.wasm");
// A single CommonJS entry avoids the ESM loader and protobuf module graph in each fresh worker.
await build({ entryPoints: ["src/preview-thread.ts"], outfile: "dist/preview-thread.cjs",
  bundle: true, minify: true, platform: "node", format: "cjs", target: "node22",
  // Validation reads our JSON schema and never parses .proto text in the worker.
  alias: { protobufjs: "protobufjs/light.js" },
  define: { "import.meta.url": "workerModuleUrl" },
  banner: { js: 'const workerModuleUrl = require("node:url").pathToFileURL(__filename).href;' } });
