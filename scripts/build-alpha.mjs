import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";

const toolchain = "1.96.1";
// Setup: rustup toolchain install 1.96.1 --profile minimal --target wasm32-unknown-unknown
const rustc = execFileSync("rustup", ["which", "--toolchain", toolchain, "rustc"], { encoding: "utf8" }).trim();
execFileSync("rustup", ["run", toolchain, "cargo", "build", "--locked", "--release",
  "--target", "wasm32-unknown-unknown", "--manifest-path", "native/alpha-mask/Cargo.toml"], {
  stdio: "inherit",
  env: { ...process.env, RUSTC: rustc, RUSTFLAGS: "-C target-feature=+simd128", CARGO_TARGET_DIR: "out/alpha-build" },
});
copyFileSync("out/alpha-build/wasm32-unknown-unknown/release/cricut_alpha_mask.wasm", "src/alpha-mask.wasm");
