import { execFileSync } from "node:child_process";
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
