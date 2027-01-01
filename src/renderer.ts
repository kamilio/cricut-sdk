import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workerData } from "node:worker_threads";

export type RenderSticker = {
  nativeWidth: number; nativeHeight: number; scaleX: number; scaleY: number;
  transform: number[]; border: number; color: number[]; fillRule: number;
  cutPath: string; cachedBorderPath?: string; cachedPrintPath?: string;
  x: number; y: number; rotation: boolean;
};
export type RenderCheck = {
  pixelWidth: number; pixelHeight: number; depth: number;
  cutBounds: number[] | null; artworkPathOverlap: number; borderComponents: number;
  cachedBorderBounds: number[] | null; cachedBorderOverlap: number | null;
  cachedBorderComponents: number; cachedBorderHoles: boolean;
  cachedPrintBounds: number[] | null; cachedPrintOverlap: number | null;
};
type Kernel = {
  memory: WebAssembly.Memory;
  inspect_png(input: number, length: number): number;
  alloc(length: number): number;
  free(pointer: number, length: number): void;
  create(width: number, height: number): number;
  destroy(state: number): void;
  add(state: number, config: number, length: number, png: number, pngLength: number): number;
  response_ptr(state: number): number;
  response_len(state: number): number;
  footprint_ptr(state: number, index: number): number;
  footprint_len(state: number, index: number): number;
  footprint_width(state: number, index: number): number;
  footprint_height(state: number, index: number): number;
  collisions(state: number, pairs: number, length: number, radius: number): number;
  finish(state: number): number;
  png_ptr(state: number): number;
  png_len(state: number): number;
};
export const compiled = workerData instanceof WebAssembly.Module ? workerData :
  new WebAssembly.Module(readFileSync(new URL("./renderer.wasm", import.meta.url)));

// Share compiled instructions only. Every render owns a fresh linear memory.
export function createRenderer(width: number, height: number) {
  const wasm = new WebAssembly.Instance(compiled).exports as Kernel;
  const state = wasm.create(width, height) >>> 0;
  if (!state) throw new Error("Cannot allocate renderer pixels");
  let count = 0;
  const view = (pointer: number, length: number) => new Uint8Array(wasm.memory.buffer, pointer >>> 0, length >>> 0);
  const response = () => JSON.parse(new TextDecoder().decode(view(wasm.response_ptr(state), wasm.response_len(state))));
  const copy = (bytes: Uint8Array) => {
    const pointer = wasm.alloc(bytes.length) >>> 0;
    if (!pointer) throw new Error("Cannot allocate renderer input");
    view(pointer, bytes.length).set(bytes);
    return pointer;
  };
  return {
    add(config: RenderSticker, png: Uint8Array) {
      const json = Buffer.from(JSON.stringify(config));
      let input = 0, image = 0;
      try {
        input = copy(json); image = copy(png);
        const success = wasm.add(state, input, json.length, image, png.length);
        const result = response();
        if (!success) {
          if (result?.pathError) assert(false, result.pathError);
          throw new Error(result);
        }
        const index = count++;
        return { check: result as RenderCheck,
          footprint: { data: view(wasm.footprint_ptr(state, index), wasm.footprint_len(state, index)).slice(),
            width: wasm.footprint_width(state, index), height: wasm.footprint_height(state, index) } };
      } finally {
        if (input) wasm.free(input, json.length);
        if (image) wasm.free(image, png.length);
      }
    },
    collisions(pairs: { a: number; b: number }[], radius: number): number[] {
      if (!pairs.length) return [];
      const json = Buffer.from(JSON.stringify(pairs)), input = copy(json);
      try {
        const success = wasm.collisions(state, input, json.length, radius), result = response();
        if (!success) throw new Error(result);
        return result;
      } finally { wasm.free(input, json.length); }
    },
    finish(): Buffer {
      if (!wasm.finish(state)) throw new Error(response());
      return Buffer.from(view(wasm.png_ptr(state), wasm.png_len(state)));
    },
    dispose() { wasm.destroy(state); },
  };
}

/** Validate a PNG without moving decoded pixels into the JS heap. */
export function inspectPng(bytes: Uint8Array): boolean {
  const wasm = new WebAssembly.Instance(compiled).exports as Kernel;
  const pointer = wasm.alloc(bytes.length) >>> 0;
  if (!pointer) throw new RangeError("Cannot allocate PNG input");
  try {
    new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes);
    const result = wasm.inspect_png(pointer, bytes.length);
    if (!result) throw new Error("Invalid PNG pixel data and checksums");
    return result === 2;
  } finally { wasm.free(pointer, bytes.length); }
}
