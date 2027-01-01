import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import jpeg from "jpeg-js";
import { readPng } from "./png.js";
import { inspectPng } from "./renderer.js";
import { resolveAuth } from "./auth.js";
import { decodeCanvas, decodeImage, encodeCanvas, processCutPaths } from "./native.js";
import { validateStickerPix } from "./stickerpix.js";
import { stickerCacheLayers, stickerImageLayer, type StickerPixArtwork } from "./preview.js";
import { renderStickerPixInWorker, nestStickerPixInWorker } from "./preview-worker.js";
import type { Canvas, CanvasPage, CricutAuth, ImageBody, ImageUpload, NativeRecord, Project, SavedCanvas } from "./types.js";

export const CRICUT_API_URL = "https://apis.cricut.com";
export const CANVAS_MEDIA_TYPE = "application/vnd.cricut.canvas-v5+protobuf";
export const IMAGE_MEDIA_TYPE = "application/vnd.cricut.image-v5+protobuf";
export type CricutClientOptions = { getAuth?: () => Promise<CricutAuth> | CricutAuth; fetch?: typeof fetch; clientVersion?: string; timeoutMs?: number;
  /** @deprecated Path operations now run in-process on every platform. No native helper is executed. */
  allowNativeHelper?: boolean };
const segment = (value: string | number) => {
  assert((typeof value === "string" && value.trim() && value !== "." && value !== "..") ||
    (typeof value === "number" && Number.isSafeInteger(value)), "A nonempty resource ID is required");
  return encodeURIComponent(String(value));
};

export class CricutHttpError extends Error {
  constructor(readonly status: number, readonly method: string, readonly path: string, readonly retryAfter: string | null) {
    super(`Cricut ${method} ${path}: HTTP ${status}`);
    this.name = "CricutHttpError";
  }
}

export class CricutCloudClient {
  readonly getAuth: () => Promise<CricutAuth> | CricutAuth;
  private readonly fetcher: typeof fetch;
  private readonly clientVersion: string;
  private readonly timeoutMs: number | undefined;
  constructor(options: CricutClientOptions = {}) {
    this.getAuth = options.getAuth || resolveAuth;
    this.fetcher = options.fetch || fetch;
    this.clientVersion = options.clientVersion || "10.16.114";
    this.timeoutMs = options.timeoutMs;
    assert(this.timeoutMs === undefined || (Number.isSafeInteger(this.timeoutMs) && this.timeoutMs > 0), "timeoutMs must be a positive integer");
  }

  /** Bind a multi-request workflow to its owner, including refreshed credentials. */
  forAccount(userUuid: string): CricutCloudClient {
    return new CricutCloudClient({ fetch: this.fetcher, clientVersion: this.clientVersion, timeoutMs: this.timeoutMs,
      getAuth: async () => {
        const auth = await this.getAuth();
        assert.equal(auth.userUuid, userUuid, "Cricut account changed; resume with the original account");
        return auth;
      } });
  }

  async request(endpoint: string, options: RequestInit = {}): Promise<Response> {
    return this.requestWithAuth(endpoint, options, await this.getAuth());
  }

  private async requestWithAuth(endpoint: string, options: RequestInit, auth: CricutAuth, beforeSend?: () => Promise<void>): Promise<Response> {
    assert(endpoint.startsWith("/") && !endpoint.startsWith("//"), "Use a relative Cricut API path");
    const url = new URL(endpoint, CRICUT_API_URL);
    assert.equal(url.origin, CRICUT_API_URL, "Credentials are restricted to the Cricut API origin");
    assert(auth.accessToken, "Cricut access token is missing");
    assert(auth.expiresAt === undefined || (Number.isFinite(auth.expiresAt) && auth.expiresAt > Date.now()), "Cricut session expired; sign in to Design Space again or supply a fresh token");
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${auth.accessToken}`);
    headers.set("X-Cricut-Client", `design3.appdesign@${this.clientVersion}`);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    // Journal non-idempotent work only after local validation and credentials
    // are accepted, immediately before handing the request to the transport.
    await beforeSend?.();
    const deadline = this.timeoutMs === undefined ? undefined : AbortSignal.timeout(this.timeoutMs);
    const signal = deadline ? (options.signal ? AbortSignal.any([options.signal, deadline]) : deadline) : options.signal;
    let response: Response;
    try { response = await this.fetcher(url, { ...options, headers, signal, redirect: "error" }); }
    catch {
      if (signal?.aborted) throw new Error("Cricut request timed out or was cancelled");
      throw new Error("Cricut request failed before a response was received");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CricutHttpError(response.status, options.method || "GET", url.pathname, response.headers.get("Retry-After"));
    }
    return response;
  }

  async listCanvases(start?: string): Promise<CanvasPage> {
    return (await this.request(`/canvas/v5/canvases${start === undefined ? "" : `?start=${segment(start)}`}`)).json();
  }
  async cutPaths(paths: string[], operation: "encrypt" | "parse"): Promise<string[]> {
    const auth = await this.getAuth();
    // Settings are account-specific. Never reuse one account's settings after getAuth changes.
    const settings = await (await this.requestWithAuth("/v4/Users/Settings", { headers: { "X-Local-ID": "0" } }, auth)).json();
    return processCutPaths(paths, settings, operation);
  }
  async getCanvasBytes(canvasId: string): Promise<Uint8Array> {
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}`, { headers: { Accept: CANVAS_MEDIA_TYPE } });
    if (response.headers.get("Content-Type")?.split(";")[0].trim() !== CANVAS_MEDIA_TYPE) {
      await response.body?.cancel();
      throw new Error("Cricut returned an unexpected canvas content type");
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  async getCanvas(canvasId: string): Promise<Canvas> { return decodeCanvas(await this.getCanvasBytes(canvasId)); }
  async createCanvas(canvas: Canvas, options: { beforeSend?: () => Promise<void>; artwork?: StickerPixArtwork[] } = {}): Promise<SavedCanvas> {
    assert(canvas.CanvasName?.trim() && canvas.CanvasRootGraphic, "A named canvas with artwork is required");
    if (canvas.ProjectTypes?.includes("F459")) {
      if (options.artwork) {
        const { report } = await renderStickerPixInWorker(canvas, snapshotArtwork(options.artwork));
        assert(report.ok, report.errors.join("; "));
      } else await this.checkStickerPix(canvas);
    }
    return (await this.requestWithAuth("/canvas/v5/canvases?saveReason=MANUAL_SAVE", {
      method: "POST", headers: { "Content-Type": CANVAS_MEDIA_TYPE }, body: Buffer.from(encodeCanvas(canvas))
    }, await this.getAuth(), options.beforeSend)).json();
  }
  async updateCanvas(canvasId: string, canvas: Canvas, expected: Canvas): Promise<{ canvasId: string; verified: true; atomic: false }> {
    assert(canvas.CanvasName?.trim() && canvas.CanvasRootGraphic, "A named canvas with artwork is required");
    assert(expected?.CanvasRootGraphic, "Supply the original canvas as expected before updating");
    if (canvas.ProjectTypes?.includes("F459")) await this.checkStickerPix(canvas);
    const body = Buffer.from(encodeCanvas(canvas));
    const current = await this.request(`/canvas/v5/canvases/${segment(canvasId)}`, { headers: { Accept: CANVAS_MEDIA_TYPE } });
    assert(current.headers.get("Content-Type")?.split(";")[0].trim() === CANVAS_MEDIA_TYPE, "Cricut returned an unexpected canvas content type");
    assert(isDeepStrictEqual(decodeCanvas(new Uint8Array(await current.arrayBuffer())), decodeCanvas(encodeCanvas(expected))),
      "Canvas changed since it was read; reload it and reapply the edit");
    const headers: Record<string, string> = { "Content-Type": CANVAS_MEDIA_TYPE };
    const etag = current.headers.get("ETag");
    if (etag && !etag.startsWith("W/")) headers["If-Match"] = etag;
    else if (current.headers.has("Last-Modified")) headers["If-Unmodified-Since"] = current.headers.get("Last-Modified")!;
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}?saveReason=MANUAL_SAVE`, { method: "PUT", headers, body });
    await response.body?.cancel();
    await this.verifyCanvas(canvasId, canvas);
    // Cricut currently ignores both HTTP conditional headers. The baseline
    // check prevents stale edits, but cannot promise an atomic server update.
    return { canvasId, verified: true, atomic: false };
  }
  async deleteCanvas(canvasId: string): Promise<void> {
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}`, { method: "DELETE" });
    await response.body?.cancel();
  }
  async verifyCanvas(canvasId: string, expected: Canvas): Promise<{ ok: true; canvasId: string }> {
    const actual = await this.getCanvas(canvasId);
    assert(isDeepStrictEqual(actual, decodeCanvas(encodeCanvas(expected))), "Saved canvas differs from the expected native data");
    return { ok: true, canvasId };
  }
  async setPreview(canvasId: string, image: Blob): Promise<void> {
    assert(["image/png", "image/jpeg"].includes(image.type), "Preview must be PNG or JPEG");
    await validateImage(image);
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}/preview`, { method: "PUT", headers: { "Content-Type": image.type }, body: image });
    await response.body?.cancel();
  }
  async uploadImage(image: Blob, name: string, beforeSend?: () => Promise<void>): Promise<ImageUpload> {
    assert(image.type === "image/png", "Use a PNG for Print Then Cut uploads");
    assert(typeof name === "string" && name.trim(), "Image name is required");
    const visible = await validateImage(image);
    assert(visible, "A sticker image must contain visible pixels; the PNG is fully transparent");
    const form = new FormData();
    form.append("image", image, name);
    // The default traces alpha boundaries. trace_option=print produces a rectangular cut path.
    return (await this.requestWithAuth("/imagegenerator/v3/uploads/images", { method: "POST", body: form }, await this.getAuth(), beforeSend)).json();
  }
  async deleteImage(imageId: number, imageUuid: string): Promise<void> {
    assert(Number.isSafeInteger(imageId) && imageId < 0, "An uploaded image has a negative image ID");
    // Design Space removes the library entry separately from the uploaded native file.
    const resource = `/imageupload/v1/Images/user/${segment(imageId)}/${segment(imageUuid)}`;
    const removed = await this.request(`/content/Images/removemy?imageId=${segment(imageId)}`);
    assert(await removed.json() === true, "Cricut did not confirm removal from the image library");
    const response = await this.request(resource, { method: "DELETE" });
    await response.body?.cancel();
  }
  async getImageBytes(imageId: number, imageUuid: string): Promise<Uint8Array> {
    assert(Number.isSafeInteger(imageId) && imageId !== 0, "A nonzero image ID is required");
    const response = await this.request(`/canvas/v5/images/${segment(imageId)}/${segment(imageUuid)}`, { headers: { Accept: IMAGE_MEDIA_TYPE } });
    if (response.headers.get("Content-Type")?.split(";")[0].trim() !== IMAGE_MEDIA_TYPE) {
      await response.body?.cancel();
      throw new Error("Cricut returned an unexpected image content type");
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  async getImage(imageId: number, imageUuid: string): Promise<ImageBody> { return decodeImage(await this.getImageBytes(imageId, imageUuid)); }

  /** Download the print bitmap referenced by a native upload. Never send auth to its CDN. */
  async getImageFill(imageId: number, imageUuid: string, fileName: string): Promise<Uint8Array> {
    const bytes = await this.downloadImageFill(imageId, imageUuid, fileName);
    validatePng(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return bytes;
  }

  private async downloadImageFill(imageId: number, imageUuid: string, fileName: string): Promise<Uint8Array> {
    assert(Number.isSafeInteger(imageId) && imageId !== 0, "A nonzero image ID is required");
    // Legacy canvases store an empty image UUID. Design Space resolves those
    // image IDs through the same endpoint using EmptyGuid().
    const result = await (await this.request(`/canvas/v5/images/${segment(imageId)}/${segment(imageUuid || "00000000-0000-0000-0000-000000000000")}/layerfillUrl/${segment(fileName)}`)).json();
    let url: URL;
    try { url = new URL(result.layerFillUrl); } catch { throw new Error("Cricut returned no valid print bitmap URL"); }
    assert(url.protocol === "https:" && (url.hostname === "cricut.com" || url.hostname.endsWith(".cricut.com")) &&
      !url.username && !url.password && !url.port, "Print bitmap URL must use the Cricut HTTPS CDN");
    let response: Response;
    try { response = await this.fetcher(url, { signal: this.timeoutMs === undefined ? undefined : AbortSignal.timeout(this.timeoutMs), redirect: "error" }); }
    catch { throw new Error("Cricut print bitmap download failed or timed out"); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Cricut print bitmap ${imageId}/${imageUuid}/${fileName}: HTTP ${response.status}. The referenced artwork is unavailable; no substitute image was used.`);
    }
    if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "image/png") {
      await response.body?.cancel();
      throw new Error("Expected a PNG print bitmap");
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Read-only proof of native artwork and cut correspondence, without opening the app. */
  async previewStickerPix(canvas: Canvas) {
    // The worker validates and decodes every PNG before rendering. Avoid a
    // second full pixel decode on the server's event loop during download.
    return renderStickerPixInWorker(canvas, await this.getStickerPixArtworkForSheets([canvas]));
  }

  async checkStickerPix(canvas: Canvas) {
    const geometry = validateStickerPix(canvas);
    assert(geometry.geometryOk, geometry.errors.join("; "));
    const report = geometry.overlappingBounds.length ? (await this.previewStickerPix(canvas)).report : geometry;
    assert(report.ok, report.errors.join("; "));
    return report;
  }
  /** Fetch exact native bitmap references and decode paths without modifying cloud data. */
  async getStickerPixArtwork(canvas: Canvas): Promise<StickerPixArtwork[]> {
    return this.loadStickerPixArtwork([canvas], this.getImageFill.bind(this));
  }

  /** Fresh owned artwork for proof workers, deduplicated across all sheets. */
  async getStickerPixArtworkForSheets(canvases: Canvas[]): Promise<StickerPixArtwork[]> {
    if (this.getStickerPixArtwork !== defaultArtwork) {
      const artwork: StickerPixArtwork[] = [];
      // Providers may reuse their buffer on the next call. Snapshot each batch
      // now, sharing only aliases within this batch, never across later calls.
      for (const canvas of canvases) artwork.push(...snapshotArtwork(await this.getStickerPixArtwork(canvas)));
      return artwork;
    }
    const customFill = this.getImageFill !== defaultImageFill;
    return this.loadStickerPixArtwork(canvases, customFill ? this.getImageFill.bind(this) : this.downloadImageFill.bind(this), customFill);
  }

  /** Download once per reference across all sheets, then pack and verify off the host event loop. */
  async nestStickerPix(canvases: Canvas[], keepUpright = false) {
    const artwork = await this.getStickerPixArtworkForSheets(canvases);
    // Hash before ownership transfers to the worker. Graphic IDs survive nesting.
    const hashes = artworkFingerprints(artwork);
    const result = await nestStickerPixInWorker(canvases, artwork, keepUpright);
    return { ...result, artworkHashes: result.canvases.map(canvas => canvasArtworkHash(canvas, hashes)) };
  }

  private async loadStickerPixArtwork(canvases: Canvas[], imageFill: CricutCloudClient["getImageFill"], copyProviderBytes = false): Promise<StickerPixArtwork[]> {
    for (const canvas of canvases) {
      const geometry = validateStickerPix(canvas);
      assert(geometry.geometryOk, geometry.errors.join("; "));
    }
    const entries: StickerPixArtwork[] = [], encoded: string[] = [];
    const downloads = new Map<string, { imageId: number; imageUuid: string; fileName: string; entries: StickerPixArtwork[] }>();
    const slots: { entry: StickerPixArtwork; key: "cutPath" | "cachedBorderPath" | "cachedPrintPath" }[] = [];
    const add = (entry: StickerPixArtwork, key: typeof slots[number]["key"], data: unknown) => {
      assert(typeof data === "string" || data instanceof Uint8Array, "Missing native cut path");
      encoded.push(typeof data === "string" ? data : Buffer.from(data).toString("base64"));
      slots.push({ entry, key });
    };
    for (const canvas of canvases) for (const g of canvas.CanvasRootGraphic!.GraphicContainer!.Children!) {
      const layer = stickerImageLayer(g), fill = layer.LayerFill!.FillBitmap!;
      const source = layer.LayerImageDetails?.find(s => s.ImageSourceUuid === fill.ImageSourceUuid);
      const fileName = (fill.PrintMetaData as NativeRecord)?.FileName;
      assert(source && Number.isSafeInteger(source.ImageSourceId) && typeof source.ImageSourceUuid === "string" && typeof fileName === "string",
        `${g.DisplayName}: missing native print bitmap reference`);
      const entry: StickerPixArtwork = { graphicId: g.GraphicId!, png: new Uint8Array(), cutPath: "" };
      const imageId = source.ImageSourceId!, imageUuid = source.ImageSourceUuid || "00000000-0000-0000-0000-000000000000";
      const reference = `${segment(imageId)}/${segment(imageUuid)}/${segment(fileName)}`;
      const download = downloads.get(reference);
      if (download) download.entries.push(entry);
      else downloads.set(reference, { imageId, imageUuid, fileName, entries: [entry] });
      entries.push(entry); add(entry, "cutPath", layer.LayerData);
      const cache = stickerCacheLayers(g, layer);
      if (!cache) continue;
      const { border, print } = cache;
      add(entry, "cachedBorderPath", border.LayerGraphic!.LayerData);
      add(entry, "cachedPrintPath", print.LayerGraphic!.LayerData);
    }
    const pending = downloads.values();
    let failed = false;
    // Bound simultaneous download buffers; repeated references share bytes only
    // within this operation. Every later preview fetches fresh account data.
    const work = [this.cutPaths(encoded, "parse").then(decoded => {
      assert(decoded.length === slots.length, "Path decoder returned an incomplete set of paths");
      slots.forEach((slot, i) => { slot.entry[slot.key] = decoded[i]; });
    }), ...Array.from({ length: Math.min(copyProviderBytes ? 1 : 4, downloads.size) }, async () => {
      while (!failed) {
        const next = pending.next();
        if (next.done) return;
        const download = next.value;
        const bytes = await imageFill(download.imageId, download.imageUuid, download.fileName);
        // A custom provider may reuse its buffer on its next call. Snapshot it
        // before advancing, while repeated references share this owned copy.
        const png = copyProviderBytes ? new Uint8Array(bytes) : bytes;
        for (const entry of download.entries) entry.png = png;
      }
    })];
    // Stop queued downloads on failure and settle active work before returning,
    // so a rejected preview does not leave downloads running in the background.
    const results = await Promise.allSettled(work.map(task => task.catch(error => { failed = true; throw error; })));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return entries;
  }
  async getProjectId(legacyCanvasId: number): Promise<string> {
    assert(Number.isSafeInteger(legacyCanvasId) && legacyCanvasId > 0, "A positive legacy canvas ID is required");
    const result = await (await this.request(`/projects/Projects/canvasId/${segment(legacyCanvasId)}/projectId`)).json() as { id: string };
    return result.id;
  }
  async getProject(projectId: string): Promise<Project> {
    const projects = await (await this.request(`/projects/Projects/${segment(projectId)}`)).json() as Project[];
    assert(projects.length, "Project was not returned by Cricut");
    return projects[0];
  }
  async deleteProject(projectId: string): Promise<void> {
    const response = await this.request(`/projects/Projects/${segment(projectId)}`, { method: "DELETE" });
    await response.body?.cancel();
  }
}

// Retain the original methods so instance, subclass and prototype providers keep
// their behavior when previewing; only the standard downloader skips duplicate decoding.
const defaultArtwork = CricutCloudClient.prototype.getStickerPixArtwork;
const defaultImageFill = CricutCloudClient.prototype.getImageFill;

function snapshotArtwork(artwork: StickerPixArtwork[]): StickerPixArtwork[] {
  const copies = new Map<Uint8Array, Uint8Array>();
  return artwork.map(entry => {
    let png = copies.get(entry.png);
    if (!png) { png = new Uint8Array(entry.png); copies.set(entry.png, png); }
    return { ...entry, png };
  });
}

/** Exact bytes and decoded contours that produced an approved proof. */
export function artworkFingerprints(artwork: StickerPixArtwork[]): Map<string, string> {
  const bytes = new Map<Uint8Array, string>(), hashes = new Map<string, string>();
  for (const entry of artwork) {
    let png = bytes.get(entry.png);
    if (!png) { png = createHash("sha256").update(entry.png).digest("hex"); bytes.set(entry.png, png); }
    assert(!hashes.has(entry.graphicId), "Duplicate artwork graphic ID");
    hashes.set(entry.graphicId, createHash("sha256").update(JSON.stringify({ png, cutPath: entry.cutPath,
      cachedBorderPath: entry.cachedBorderPath, cachedPrintPath: entry.cachedPrintPath })).digest("hex"));
  }
  return hashes;
}
export function canvasArtworkHash(canvas: Canvas, hashes: Map<string, string>): string {
  const entries = canvas.CanvasRootGraphic!.GraphicContainer!.Children!.map(g => {
    const fingerprint = hashes.get(g.GraphicId!);
    assert(fingerprint, "Missing artwork fingerprint");
    return [g.GraphicId!, fingerprint];
  }).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function projectUrl(projectId: string): string { return `https://design.cricut.com/landing/project-detail/${segment(projectId)}`; }


async function validateImage(image: Blob) {
  const bytes = Buffer.from(await image.arrayBuffer());
  if (image.type === "image/png") return validatePng(bytes);
  else {
    assert(bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255, "The file is not a JPEG");
    try {
      assert(bytes.at(-2) === 255 && bytes.at(-1) === 217);
      jpeg.decode(bytes, { tolerantDecoding: false, maxResolutionInMP: Infinity, maxMemoryUsageInMB: Infinity });
    } catch { throw new Error("The file is not a complete JPEG with valid pixel data"); }
  }
}

function validatePng(bytes: Buffer) {
  assert(bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0,
    "The file is not a PNG with valid dimensions");
  try {
    try { return inspectPng(bytes); }
    catch (error) {
      // Preserve the prior supported sizes if WASM runs out of address space.
      if (!(error instanceof RangeError || error instanceof WebAssembly.RuntimeError)) throw error;
      return readPng(bytes).data.some((alpha, index) => index % 4 === 3 && alpha > 0);
    }
  } catch { throw new Error("The file is not a PNG with valid pixel data and checksums"); }
}
