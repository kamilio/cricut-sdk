/*
Ported from tiny-skia 0.10, BSD-3-Clause.
Sources: https://github.com/RazrFalcon/tiny-skia/tree/v0.10.0
  src/pipeline/highp.rs (bicubic, sampler_4x4, load/store_8888)
  src/shaders/pattern.rs (filter selection)
  src/scan/path_aa.rs (SuperBlitter coverage), src/edge.rs (fixed-point rounding)
The SVG transform follows resvg 0.34.1 at zimond/resvg commit 3495d870.

Copyright (c) 2011 Google Inc. All rights reserved.
Copyright (c) 2020 Yevhenii Reizner All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

  * Redistributions of source code must retain the above copyright
    notice, this list of conditions and the following disclaimer.

  * Redistributions in binary form must reproduce the above copyright
    notice, this list of conditions and the following disclaimer in
    the documentation and/or other materials provided with the
    distribution.

  * Neither the name of the copyright holder nor the names of its
    contributors may be used to endorse or promote products derived
    from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

import { readFileSync } from "node:fs";
import type { PNGWithMetadata } from "pngjs";

type Sampler = {
  memory: WebAssembly.Memory;
  alloc(length: number): number;
  free(pointer: number, length: number): void;
  alpha(input: number, sourceWidth: number, sourceHeight: number,
    nativeWidth: number, nativeHeight: number, width: number, height: number, output: number): number;
};

const bytes = readFileSync(new URL("./alpha-mask.wasm", import.meta.url));
// Compiled code is shared. Artwork memory belongs to a single render.
const compiled = WebAssembly.validate(bytes) ? new WebAssembly.Module(bytes) : undefined;

export function createAlphaSampler() {
  let wasm: Sampler | undefined;
  try { if (compiled) wasm = new WebAssembly.Instance(compiled).exports as Sampler; }
  catch { /* Retain Resvg when an instance cannot allocate its initial memory. */ }
  return (pixels: Pick<PNGWithMetadata, "width" | "height" | "depth" | "data">,
    nativeWidth: number, nativeHeight: number, width: number, height: number): Uint8Array | undefined => {
    if (!wasm || !pixels || pixels.depth !== 8 || !(pixels.data instanceof Uint8Array) ||
      ![pixels.width, pixels.height, width, height].every(value => Number.isSafeInteger(value) && value > 0) ||
      width > 1600 || height > 1600 || pixels.data.length !== pixels.width * pixels.height * 4 ||
      pixels.data.length > 0xffffffff || (pixels.width + 1) * (pixels.height + 1) * 4 > 0xffffffff ||
      ![nativeWidth, nativeHeight].every(value => Number.isFinite(value) && value > 0)) return undefined;
    nativeWidth = Math.fround(nativeWidth); nativeHeight = Math.fround(nativeHeight);
    if (![nativeWidth, nativeHeight].every(value => Number.isFinite(value) && value > 0)) return undefined;

    let input = 0, output = 0;
    try {
      input = wasm.alloc(pixels.data.length) >>> 0;
      if (!input) return undefined;
      new Uint8Array(wasm.memory.buffer, input, pixels.data.length).set(pixels.data);
      output = wasm.alloc(width * height) >>> 0;
      if (!output || !wasm.alpha(input, pixels.width, pixels.height, nativeWidth, nativeHeight, width, height, output)) return undefined;
      return new Uint8Array(wasm.memory.buffer, output, width * height).slice();
    } catch {
      // Wasm addressability/allocation failures retain the existing Resvg path.
      return undefined;
    } finally {
      if (input) wasm.free(input, pixels.data.length);
      if (output) wasm.free(output, width * height);
    }
  };
}
