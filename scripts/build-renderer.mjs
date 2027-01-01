import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const toolchain = "1.96.1";
// Setup: rustup toolchain install 1.96.1 --profile minimal --target wasm32-unknown-unknown
const rustc = execFileSync("rustup", ["which", "--toolchain", toolchain, "rustc"], { encoding: "utf8" }).trim();
execFileSync("rustup", ["run", toolchain, "cargo", "build", "--locked", "--release", "--lib",
  "--target", "wasm32-unknown-unknown", "--manifest-path", "native/renderer/Cargo.toml"], {
  stdio: "inherit",
  env: { ...process.env, RUSTC: rustc, RUSTFLAGS: "-C target-feature=+simd128", CARGO_TARGET_DIR: "out/renderer-build" },
});
const require = createRequire(import.meta.url);
const optimizer = join(dirname(require.resolve("binaryen")), "bin/wasm-opt");
// Large single-caller functions cost more to optimize during the first render.
execFileSync(process.execPath, [optimizer, "out/renderer-build/wasm32-unknown-unknown/release/cricut_renderer.wasm",
  "-O3", "--all-features", "--one-caller-inline-max-function-size=100",
  "-o", "src/renderer.wasm"], { stdio: "inherit" });

// Request background optimization during server startup, only for this module.
// Engines without compilation-hint support ignore this optional custom section.
// https://github.com/WebAssembly/compilation-hints
const bytes = readFileSync("src/renderer.wasm");
let offset = 8, functions = 0, codeSection = 0;
const readU32 = () => {
  let value = 0, shift = 0, byte;
  do { byte = bytes[offset++]; value |= (byte & 127) << shift; shift += 7; } while (byte & 128);
  return value >>> 0;
};
while (offset < bytes.length) {
  const start = offset, id = bytes[offset++], length = readU32(), end = offset + length;
  if (id === 3) functions = readU32();
  if (id === 10) codeSection = start;
  offset = end;
}
assert(functions > 0 && codeSection > 0);
const encodeU32 = value => {
  const encoded = [];
  do { const byte = value & 127; value >>>= 7; encoded.push(byte | (value ? 128 : 0)); } while (value);
  return encoded;
};
const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter(entry => entry.kind === "function").length;
const name = Buffer.from("metadata.code.compilation_priority");
const payload = [...encodeU32(name.length), ...name, ...encodeU32(functions)];
for (let index = imported; index < imported + functions; index++) {
  // Function index, function-level offset, hint length, compilation and optimization priorities.
  payload.push(...encodeU32(index), 0, 2, 0, 0);
}
writeFileSync("src/renderer.wasm", Buffer.concat([bytes.subarray(0, codeSection),
  Buffer.from([0, ...encodeU32(payload.length), ...payload]), bytes.subarray(codeSection)]));
