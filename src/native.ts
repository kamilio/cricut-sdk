import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import protobuf from "protobufjs";
import descriptor from "./schema.json" with { type: "json" };
import type { Canvas, Graphic, ImageBody, Matrix, NativeRecord, Placement } from "./types.js";

export const NATIVE_SCHEMA_VERSION = "Design Space 9.83.76";
const protocol = protobuf.Root.fromJSON(descriptor).resolveAll();
const pathProtocol = protobuf.parse(`syntax="proto3";
message Settings { string setting1=1; string setting2=2; string settings1=3; string settings2=4; string settings3=5; string settings4=6; string settings5=7; string settings6=8; string settings7=9; string settings8=10; string settings9=11; string settings10=12; string settings11=13; }
message Paths { repeated string pathData=1; }
message PathMessage { string logId=2; Settings userSettings=3; string responseError=5; Paths encrypt=18; Paths encrypted=19; Paths parse=34; Paths parsed=35; }
`).root.lookupType("PathMessage");

export function processCutPaths(paths: string[], settings: NativeRecord, operation: "encrypt" | "parse"): string[] {
  const bytes = pathProtocol.encode(pathProtocol.fromObject({ logId: "PATH_OPERATION", userSettings: settings, [operation]: { pathData: paths } })).finish();
  const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
  const output = execFileSync("/Applications/Cricut Design Space.app/Contents/Resources/plugins/path-operation/CricutPathOperation", [], { input: Buffer.concat([header, bytes]), timeout: 10000 });
  assert.equal(output.readUInt32LE(0), output.length - 4);
  const result = pathProtocol.toObject(pathProtocol.decode(output.subarray(4)));
  assert(!result.responseError, result.responseError);
  const values = result[operation === "encrypt" ? "encrypted" : "parsed"].pathData;
  assert.equal(values.length, paths.length);
  assert(values.every((value: string) => value.length > 0));
  return operation === "parse" ? values.map((value: string) => value.startsWith("[") ? JSON.parse(value).slice(1).join(" ") : value) : values;
}

export function roundedCardPath(size: number, radius: number): string {
  assert(size > 0 && radius > 0 && radius <= size / 2);
  const k = radius * 0.5522847498307936, end = size - radius;
  return `M ${radius} 0 L ${end} 0 C ${end+k} 0 ${size} ${radius-k} ${size} ${radius} L ${size} ${end} C ${size} ${end+k} ${end+k} ${size} ${end} ${size} L ${radius} ${size} C ${radius-k} ${size} 0 ${end+k} 0 ${end} L 0 ${radius} C 0 ${radius-k} ${radius-k} 0 ${radius} 0 Z`;
}
export function nativeType(name: string): protobuf.Type { return protocol.lookupType(name); }
export function encodeNative(name: string, value: NativeRecord): Uint8Array {
  const type = nativeType(name), message = type.fromObject(value);
  assert.equal(type.verify(message), null);
  return type.encode(message).finish();
}
export function decodeNative<T extends NativeRecord = NativeRecord>(name: string, bytes: Uint8Array): T {
  const type = nativeType(name);
  return type.toObject(type.decode(bytes), { defaults: true, longs: Number, bytes: String }) as T;
}
export const encodeCanvas = (canvas: Canvas) => encodeNative("CanvasBody", canvas);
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
  const root = decodeNative<Graphic>("Graphic", encodeNative("Graphic", image.ImageRootGraphic));
  const layers: Graphic[] = [];
  const visit = (graphic: Graphic) => {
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
        layer.LayerFill.FillBitmap.FillBitmapToLayerNativeSize ||= layer.LayerNativeSize;
      }
      for (const source of layer.LayerImageDetails || []) { source.ImageSourceName = placement.name; source.UserUuid = userUuid; }
    }
    for (const child of graphic.GraphicContainer?.Children || []) visit(child);
  };
  visit(root);
  assert.equal(layers.length, 1, "placeImage expects one uploaded raster layer");
  const size = layers[0].LayerGraphic!.LayerNativeSize!;
  assert(size?.Width && size.Height, "Uploaded image has no native dimensions");
  root.Transform = { ...identity((placement.x || 0) * 72, (placement.y || 0) * 72), A: placement.width * 72 / size.Width, D: placement.height * 72 / size.Height };
  root.NativeSize = { ...size };
  root.DisplayName = placement.name;
  root.Visible = placement.visible ?? true;
  return root;
}

export function createCanvas(name: string, graphics: Graphic[]): Canvas {
  assert(name.trim() && graphics.length, "A canvas needs a name and artwork");
  return { CanvasName: name, CanvasType: 0, CanvasSize: { Width: 0, Height: 0 }, IsCricutProjectCanvas: false, IsAutoSaveEnabled: { value: true }, CanvasRootGraphic: graphicGroup(name, graphics) };
}
