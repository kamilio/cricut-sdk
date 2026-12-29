import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import protobuf from "protobufjs";
import descriptor from "./schema.json" with { type: "json" };
import type { Canvas, Graphic, ImageBody, Matrix, NativeRecord, Placement } from "./types.js";

export const NATIVE_SCHEMA_VERSION = "Design Space 9.83.76";
export const TESTED_DESIGN_SPACE_VERSION = "10.16.114";

/** Inspect dependencies without launching Design Space or contacting a device. */
export function nativeCompatibility() {
  const helper = "Cricut Design Space.app/Contents/Resources/plugins/path-operation/CricutPathOperation";
  const executable = process.env.CRICUT_PATH_OPERATION || [join(homedir(), "Applications", helper), join("/Applications", helper)].find(existsSync);
  let appVersion: string | null = null;
  if (executable?.includes(".app/Contents/") && process.platform === "darwin") {
    const plist = executable.slice(0, executable.indexOf(".app/Contents/") + 4) + "/Contents/Info.plist";
    try { appVersion = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }).trim(); }
    catch { /* An unknown version is reported explicitly. */ }
  }
  return { schema: NATIVE_SCHEMA_VERSION, testedDesignSpaceVersion: TESTED_DESIGN_SPACE_VERSION,
    helperPath: executable ?? null, helperInstalled: !!executable && existsSync(executable), appVersion,
    helperVersionVerified: appVersion === TESTED_DESIGN_SPACE_VERSION, directDeviceSupported: false };
}
const protocol = protobuf.Root.fromJSON(descriptor).resolveAll();
const pathProtocol = protobuf.parse(`syntax="proto3";
message Settings { string setting1=1; string setting2=2; string settings1=3; string settings2=4; string settings3=5; string settings4=6; string settings5=7; string settings6=8; string settings7=9; string settings8=10; string settings9=11; string settings10=12; string settings11=13; }
message Paths { repeated string pathData=1; }
message PathMessage { string logId=2; Settings userSettings=3; string responseError=5; Paths encrypt=18; Paths encrypted=19; Paths parse=34; Paths parsed=35; }
`).root.lookupType("PathMessage");

export function processCutPaths(paths: string[], settings: NativeRecord, operation: "encrypt" | "parse"): string[] {
  assert(operation === "encrypt" || operation === "parse", "Path operation must be encrypt or parse");
  assert(Array.isArray(paths) && paths.length > 0 && paths.every(path => typeof path === "string" && path.trim()), "Supply nonempty path strings");
  const bytes = pathProtocol.encode(pathProtocol.fromObject({ logId: "PATH_OPERATION", userSettings: settings, [operation]: { pathData: paths } })).finish();
  const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
  const compatibility = nativeCompatibility(), executable = compatibility.helperPath;
  assert(executable, "Install Design Space or set CRICUT_PATH_OPERATION to its path helper executable");
  assert(!compatibility.appVersion || compatibility.helperVersionVerified,
    `Installed Design Space ${compatibility.appVersion} differs from tested ${TESTED_DESIGN_SPACE_VERSION}; revalidate the helper before using it`);
  let output: Buffer;
  try {
    output = execFileSync(executable, [], { input: Buffer.concat([header, bytes]), timeout: 10000,
      maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    throw new Error("Cricut path helper failed. Install Design Space or set CRICUT_PATH_OPERATION to its executable");
  }
  assert(output.length >= 4 && output.readUInt32LE(0) === output.length - 4, "Invalid Cricut path response frame");
  const result = pathProtocol.toObject(pathProtocol.decode(output.subarray(4)));
  assert(!result.responseError, "Cricut path helper rejected the paths");
  const values = result[operation === "encrypt" ? "encrypted" : "parsed"]?.pathData;
  assert(Array.isArray(values) && values.length === paths.length && values.every(value => typeof value === "string" && value.length > 0), "Incomplete Cricut path response");
  return operation === "parse" ? values.map((value: string) => {
    if (!value.startsWith("[")) return value;
    const parsed = JSON.parse(value);
    assert(Array.isArray(parsed) && parsed.length > 1 && parsed.slice(1).every(part => typeof part === "string" || (typeof part === "number" && Number.isFinite(part))), "Malformed parsed Cricut path");
    return parsed.slice(1).join(" ");
  }) : values;
}

export function roundedCardPath(size: number, radius: number): string {
  assert(Number.isFinite(size) && Number.isFinite(radius) && size > 0 && radius > 0 && radius <= size / 2, "Card size and radius must be finite positive numbers");
  const k = radius * 0.5522847498307936, end = size - radius;
  return `M ${radius} 0 L ${end} 0 C ${end+k} 0 ${size} ${radius-k} ${size} ${radius} L ${size} ${end} C ${size} ${end+k} ${end+k} ${size} ${end} ${size} L ${radius} ${size} C ${radius-k} ${size} 0 ${end+k} 0 ${end} L 0 ${radius} C 0 ${radius-k} ${radius-k} 0 ${radius} 0 Z`;
}
export function nativeType(name: string): protobuf.Type { return protocol.lookupType(name); }
function validateNative(type: protobuf.Type, value: NativeRecord, depth = 0): void {
  assert(depth < 100 && value && typeof value === "object" && !Array.isArray(value), `${type.name}: expected a nonrecursive message object`);
  for (const [name, input] of Object.entries(value)) {
    if (name === "$unknowns") {
      assert(Array.isArray(input), `${type.name}.$unknowns: expected encoded fields`);
      for (const raw of input) {
        const bytes = nativeBytes(raw);
        assert(bytes.length, `${type.name}: empty unknown field`);
        const reader = protobuf.Reader.create(bytes);
        while (reader.pos < reader.len) {
          const tag = reader.uint32();
          const field = type.fieldsById[tag >>> 3];
          const wire = field?.resolvedType instanceof protobuf.Type ? 2 :
            field?.resolvedType instanceof protobuf.Enum ? 0 : field ? protobuf.types.basic[field.type as keyof typeof protobuf.types.basic] : undefined;
          // Historical files can use a different wire type for the same field ID.
          assert((tag >>> 3) > 0 && (!field || ((tag & 7) !== wire && !(field.repeated && (tag & 7) === 2))),
            `${type.name}: unknown data conflicts with a known field`);
          reader.skipType(tag & 7);
        }
      }
      continue;
    }
    const field = type.fields[name];
    assert(Object.hasOwn(type.fields, name), `${type.name}: unknown field ${name}`);
    if (input === null || input === undefined) continue;
    if (field.repeated) assert(Array.isArray(input), `${field.fullName}: expected an array`);
    for (const item of field.repeated ? input as unknown[] : [input]) {
      if (field.resolvedType instanceof protobuf.Type) {
        validateNative(field.resolvedType, item as NativeRecord, depth + 1);
      } else if (field.resolvedType instanceof protobuf.Enum) {
        assert(typeof item === "string" ? Object.hasOwn(field.resolvedType.values, item) :
          typeof item === "number" && Number.isInteger(item) && item >= -2147483648 && item <= 2147483647,
          `${field.fullName}: expected an enum name or int32 value`);
      } else if (field.type === "bytes") {
        nativeBytes(item);
      } else if (field.type === "string" || field.type === "bool") {
        assert(typeof item === (field.type === "bool" ? "boolean" : "string"), `${field.fullName}: invalid scalar type`);
      } else if (field.type === "int64" || field.type === "uint64") {
        assert((typeof item === "string" && /^-?(0|[1-9][0-9]*)$/.test(item)) ||
          (typeof item === "number" && Number.isSafeInteger(item)), `${field.fullName}: use a decimal string for a 64-bit integer`);
        const number = BigInt(item as string | number), unsigned = field.type === "uint64";
        assert(number >= (unsigned ? 0n : -(1n << 63n)) && number <= (unsigned ? (1n << 64n) - 1n : (1n << 63n) - 1n), `${field.fullName}: integer out of range`);
      } else {
        assert(typeof item === "number" && Number.isFinite(item), `${field.fullName}: expected a finite number`);
        if (field.type === "uint32" || field.type === "int32") {
          assert(Number.isInteger(item) && item >= (field.type === "uint32" ? 0 : -2147483648) &&
            item <= (field.type === "uint32" ? 4294967295 : 2147483647), `${field.fullName}: integer out of range`);
        }
        if (field.type === "float") assert(Number.isFinite(Math.fround(item)), `${field.fullName}: float out of range`);
      }
    }
  }
}

function nativeBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  assert(typeof value === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value), "Native bytes must be Uint8Array or canonical base64");
  const bytes = Buffer.from(value, "base64");
  assert(bytes.toString("base64") === value, "Native bytes must be canonical base64");
  return bytes;
}

// protobufjs retains wire fields as $unknowns, but its JSON converters omit them.
function copyUnknowns(type: protobuf.Type, source: NativeRecord, target: NativeRecord, encoding: boolean): void {
  if (source.$unknowns) target.$unknowns = (source.$unknowns as unknown[]).map(value =>
    encoding ? nativeBytes(value) : Buffer.from(value as Uint8Array).toString("base64"));
  for (const field of type.fieldsArray) {
    if (!(field.resolvedType instanceof protobuf.Type) || source[field.name] == null) continue;
    const sources = field.repeated ? source[field.name] as NativeRecord[] : [source[field.name] as NativeRecord];
    const targets = field.repeated ? target[field.name] as NativeRecord[] : [target[field.name] as NativeRecord];
    sources.forEach((value, index) => copyUnknowns(field.resolvedType as protobuf.Type, value, targets[index], encoding));
  }
}

export function encodeNative(name: string, value: NativeRecord): Uint8Array {
  const type = nativeType(name);
  validateNative(type, value);
  const message = type.fromObject(value);
  copyUnknowns(type, value, message as NativeRecord, true);
  return type.encode(message).finish();
}
export function decodeNative<T extends NativeRecord = NativeRecord>(name: string, bytes: Uint8Array): T {
  const type = nativeType(name), reader = protobuf.Reader.create(bytes);
  reader.discardUnknown = false;
  const message = type.decode(reader);
  const value = type.toObject(message, { defaults: true, longs: String, bytes: String });
  copyUnknowns(type, message as NativeRecord, value, false);
  validateNative(type, value);
  return value as T;
}
export function encodeCanvas(canvas: Canvas): Uint8Array {
  const bytes = encodeNative("CanvasBody", canvas);
  const ids = new Set<string>();
  const visit = (graphic: Graphic) => {
    assert(typeof graphic.GraphicId === "string" && graphic.GraphicId.trim() && !ids.has(graphic.GraphicId),
      "Every canvas graphic must have a unique nonempty ID");
    ids.add(graphic.GraphicId);
    for (const child of graphic.GraphicContainer?.Children || []) visit(child);
  };
  if (canvas.CanvasRootGraphic) visit(canvas.CanvasRootGraphic);
  return bytes;
}
export const decodeCanvas = (bytes: Uint8Array) => decodeNative<Canvas>("CanvasBody", bytes);
export const decodeImage = (bytes: Uint8Array) => decodeNative<ImageBody>("ImageBody", bytes);
export const identity = (x = 0, y = 0): Matrix => ({ A: 1, B: 0, C: 0, D: 1, E: x, F: y });

export function graphicGroup(name: string, children: Graphic[], visible = true): Graphic {
  return { GraphicId: randomUUID(), Transform: identity(), DisplayName: name, Visible: visible, NativeSize: { Width: 0, Height: 0 }, GraphicContainer: { Children: children, GraphicGroup: {} } };
}

export function placeImage(image: ImageBody, placement: Placement, userUuid: string): Graphic {
  assert(image.ImageRootGraphic, "Image has no root graphic");
  assert(userUuid, "The owning user UUID is required for native layer metadata");
  assert(placement.width > 0 && Number.isFinite(placement.width) && placement.height > 0 && Number.isFinite(placement.height), "Image size must be positive inches");
  assert(typeof placement.name === "string" && placement.name.trim(), "Image name is required");
  assert([placement.x ?? 0, placement.y ?? 0].every(Number.isFinite), "Image coordinates must be finite inches");
  const root = decodeNative<Graphic>("Graphic", encodeNative("Graphic", image.ImageRootGraphic));
  const layers: Graphic[] = [];
  const visit = (graphic: Graphic) => {
    if (graphic.Transform) {
      const { A = 0, B = 0, C = 0, D = 0, E = 0, F = 0 } = graphic.Transform;
      assert(A === 1 && D === 1 && B === 0 && C === 0 && E === 0 && F === 0,
        "placeImage expects an untransformed upload; existing transforms must be handled explicitly");
    }
    graphic.GraphicId = randomUUID();
    if (graphic.LayerGraphic) {
      layers.push(graphic);
      const layer = graphic.LayerGraphic;
      layer.GraphicId = graphic.GraphicId;
      layer.LayerName = placement.name;
      layer.LayerContourDetails ||= {};
      layer.OriginalOutputType = layer.LayerOutputType;
      if (layer.LayerFill?.FillBitmap) {
        layer.LayerFill.FillBitmap.FillBitmapAdjustment ||= identity();
      }
      for (const source of layer.LayerImageDetails || []) { source.ImageSourceName = placement.name; source.UserUuid = userUuid; }
    }
    for (const child of graphic.GraphicContainer?.Children || []) visit(child);
  };
  visit(root);
  assert.equal(layers.length, 1, "placeImage expects one uploaded raster layer");
  const size = layers[0].LayerGraphic!.LayerNativeSize!;
  assert(size && Number.isFinite(size.Width) && Number.isFinite(size.Height) && size.Width! > 0 && size.Height! > 0, "Uploaded image has no positive finite native dimensions");
  root.Transform = { ...identity((placement.x ?? 0) * 72, (placement.y ?? 0) * 72), A: placement.width * 72 / size.Width!, D: placement.height * 72 / size.Height! };
  assert(Object.values(root.Transform).every(Number.isFinite), "Image placement exceeds finite native coordinates");
  root.NativeSize = { ...size };
  root.DisplayName = placement.name;
  root.Visible = placement.visible ?? true;
  return root;
}

export function createCanvas(name: string, graphics: Graphic[]): Canvas {
  assert(name.trim() && graphics.length, "A canvas needs a name and artwork");
  return { CanvasName: name, CanvasType: 0, CanvasSize: { Width: 0, Height: 0 }, IsCricutProjectCanvas: false, IsAutoSaveEnabled: { value: true }, CanvasRootGraphic: graphicGroup(name, graphics) };
}
