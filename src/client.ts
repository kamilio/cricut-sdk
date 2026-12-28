import assert from "node:assert/strict";
import { resolveAuth } from "./auth.js";
import { decodeCanvas, decodeImage, encodeCanvas, processCutPaths } from "./native.js";
import type { Canvas, CanvasPage, CricutAuth, ImageBody, ImageUpload, Project, SavedCanvas } from "./types.js";

export const CRICUT_API_URL = "https://apis.cricut.com";
export const CANVAS_MEDIA_TYPE = "application/vnd.cricut.canvas-v5+protobuf";
export const IMAGE_MEDIA_TYPE = "application/vnd.cricut.image-v5+protobuf";
export type CricutClientOptions = { getAuth?: () => Promise<CricutAuth> | CricutAuth; fetch?: typeof fetch; clientVersion?: string };
const segment = (value: string | number) => encodeURIComponent(String(value));

export class CricutCloudClient {
  readonly getAuth: () => Promise<CricutAuth> | CricutAuth;
  private readonly fetcher: typeof fetch;
  private readonly clientVersion: string;
  private pathSettings?: Record<string, string>;
  constructor(options: CricutClientOptions = {}) {
    this.getAuth = options.getAuth || resolveAuth;
    this.fetcher = options.fetch || fetch;
    this.clientVersion = options.clientVersion || "9.83.76";
  }

  async request(endpoint: string, options: RequestInit = {}): Promise<Response> {
    assert(endpoint.startsWith("/") && !endpoint.startsWith("//"), "Use a relative Cricut API path");
    const url = new URL(endpoint, CRICUT_API_URL);
    assert.equal(url.origin, CRICUT_API_URL, "Credentials are restricted to the Cricut API origin");
    const auth = await this.getAuth();
    assert(auth.accessToken, "Cricut access token is missing");
    assert(!auth.expiresAt || auth.expiresAt > Date.now(), "Cricut session expired; sign in to Design Space again or supply a fresh token");
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${auth.accessToken}`);
    headers.set("X-Cricut-Client", `design3.appdesign@${this.clientVersion}`);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    const response = await this.fetcher(url, { ...options, headers, redirect: "error" });
    if (!response.ok) await response.body?.cancel();
    assert(response.ok, `Cricut ${options.method || "GET"} ${url.pathname}: HTTP ${response.status}`);
    return response;
  }

  async listCanvases(start?: string): Promise<CanvasPage> {
    return (await this.request(`/canvas/v5/canvases${start === undefined ? "" : `?start=${segment(start)}`}`)).json();
  }
  async cutPaths(paths: string[], operation: "encrypt" | "parse"): Promise<string[]> {
    if (!this.pathSettings) {
      const auth = await this.getAuth(), claims = JSON.parse(Buffer.from(auth.accessToken.split(".")[1], "base64url").toString());
      const settings = await (await this.request("/v4/Users/Settings", { headers: { "X-Local-ID": "0" } })).json();
      settings.settings3 = `${claims["https://apis.cricut.com/claims/cricut-user-id"]}design3.appdesign@${this.clientVersion}`;
      this.pathSettings = settings;
    }
    return processCutPaths(paths, this.pathSettings!, operation);
  }
  async getCanvasBytes(canvasId: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.request(`/canvas/v5/canvases/${segment(canvasId)}`, { headers: { Accept: CANVAS_MEDIA_TYPE } })).arrayBuffer());
  }
  async getCanvas(canvasId: string): Promise<Canvas> { return decodeCanvas(await this.getCanvasBytes(canvasId)); }
  async createCanvas(canvas: Canvas): Promise<SavedCanvas> {
    assert(canvas.CanvasName?.trim() && canvas.CanvasRootGraphic, "A named canvas with artwork is required");
    return (await this.request("/canvas/v5/canvases?saveReason=MANUAL_SAVE", { method: "POST", headers: { "Content-Type": CANVAS_MEDIA_TYPE }, body: Buffer.from(encodeCanvas(canvas)) })).json();
  }
  async updateCanvas(canvasId: string, canvas: Canvas): Promise<void> {
    assert(canvas.CanvasName?.trim() && canvas.CanvasRootGraphic, "A named canvas with artwork is required");
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}?saveReason=MANUAL_SAVE`, { method: "PUT", headers: { "Content-Type": CANVAS_MEDIA_TYPE }, body: Buffer.from(encodeCanvas(canvas)) });
    await response.body?.cancel();
  }
  async verifyCanvas(canvasId: string, expected: Canvas): Promise<{ ok: true; canvasId: string }> {
    assert.deepEqual(await this.getCanvas(canvasId), decodeCanvas(encodeCanvas(expected)));
    return { ok: true, canvasId };
  }
  async setPreview(canvasId: string, image: Blob): Promise<void> {
    assert(["image/png", "image/jpeg"].includes(image.type), "Preview must be PNG or JPEG");
    const response = await this.request(`/canvas/v5/canvases/${segment(canvasId)}/preview`, { method: "PUT", headers: { "Content-Type": image.type }, body: image });
    await response.body?.cancel();
  }
  async uploadImage(image: Blob, name: string): Promise<ImageUpload> {
    assert(image.type === "image/png", "Use a transparent PNG for Print Then Cut uploads");
    const form = new FormData();
    form.append("image", image, name);
    return (await this.request("/imagegenerator/v3/uploads/images?trace_option=print", { method: "POST", body: form })).json();
  }
  async getImageBytes(imageId: number, imageUuid: string): Promise<Uint8Array> {
    assert(Number.isInteger(imageId) && imageId !== 0, "A nonzero image ID is required");
    return new Uint8Array(await (await this.request(`/canvas/v5/images/${segment(imageId)}/${segment(imageUuid)}`, { headers: { Accept: IMAGE_MEDIA_TYPE } })).arrayBuffer());
  }
  async getImage(imageId: number, imageUuid: string): Promise<ImageBody> { return decodeImage(await this.getImageBytes(imageId, imageUuid)); }
  async getProjectId(legacyCanvasId: number): Promise<string> {
    const result = await (await this.request(`/projects/Projects/canvasId/${segment(legacyCanvasId)}/projectId`)).json() as { id: string };
    return result.id;
  }
  async getProject(projectId: string): Promise<Project> {
    const projects = await (await this.request(`/projects/Projects/${segment(projectId)}`)).json() as Project[];
    assert(projects.length, "Project was not returned by Cricut");
    return projects[0];
  }
}

export function projectUrl(projectId: string): string { return `https://design.cricut.com/landing/project-detail/${segment(projectId)}`; }
