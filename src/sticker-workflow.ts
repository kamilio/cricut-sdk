import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import type { HandlerFs } from "toolcraft";
import { CricutCloudClient, CricutHttpError, projectUrl, artworkFingerprints, canvasArtworkHash } from "./client.js";
import { decodeCanvas, encodeCanvas } from "./native.js";
import { createStickerPixSheets, STICKERPIX, type StickerPixItem } from "./stickerpix.js";
import { extractStickerArtworkInWorker } from "./preview-worker.js";
import type { ExtractedSticker } from "./extract.js";
import type { SavedCanvas } from "./types.js";
import type { nestStickerPixSheets } from "./nesting.js";

type Artifact = { file: string; sha256: string };
type WorkflowImage = Artifact & Omit<ExtractedSticker, "png"> & {
  name: string; width: number; height: number; quantity: number;
  imageId?: number; imageUuid?: string; uploading?: boolean;
};
type Sheet = Artifact & { artworkHash?: string; preview: Artifact; report: ReturnType<typeof nestStickerPixSheets>["reports"][number];
  saving?: boolean; saved?: SavedCanvas; previewSet?: boolean; url?: string };
export type StickerManifest = {
  version: 1; name: string; maxSize: number; keepUpright: boolean;
  source: Artifact & { width: number; height: number; background: string };
  warnings: string[]; images: WorkflowImage[]; reviews: Artifact[]; account?: string;
  prepared?: { inputs: string; approval: string; sheets: Sheet[] };
};
export type StickerOptions = { name?: string; maxSize?: number; quantity?: number; keepUpright?: boolean };
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => hash(JSON.stringify(value));
// Intrinsic JavaScript Array length boundary, not an application quota.
export const MAX_STICKER_COPIES = 0xffffffff;
function finalize<T>(fs: HandlerFs, operation: (fs: HandlerFs) => Promise<T>): Promise<T> {
  return fs.finalize ? fs.finalize(operation) : operation(fs);
}
const alreadyExists = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "EEXIST";
async function writeExclusive(fs: HandlerFs, file: string, data: string | Uint8Array) {
  try { await fs.writeFile(file, data, { flag: "wx" }); }
  catch (error) {
    // Exclusive-create rejection belongs to another writer. Other failures can
    // leave our newly created partial output, which must not survive rollback.
    if (!alreadyExists(error)) await finalize(fs, clean => clean.unlink(file)).catch(() => {});
    throw error;
  }
}

async function noSymlinks(fs: HandlerFs, file: string) {
  for (let current = file;; current = dirname(current)) {
    assert(!(await fs.lstat(current)).isSymbolicLink(), `Workflow files must not be symbolic links: ${current}`);
    if (dirname(current) === current) break;
  }
}
function artifactPath(manifestFile: string, file: string) {
  assert(typeof file === "string" && file.length && file === basename(file) && file !== "." && file !== ".." && !file.includes("\\"),
    "Workflow artifact paths must be filenames inside the project directory");
  return join(dirname(manifestFile), file);
}
async function readArtifact(fs: HandlerFs, manifestFile: string, artifact: Artifact) {
  assert(fs.readBytes, "The filesystem adapter must support binary reads");
  const file = artifactPath(manifestFile, artifact.file);
  await noSymlinks(fs, file);
  const bytes = await fs.readBytes(file);
  assert.equal(hash(bytes), artifact.sha256, `Changed artifact: ${artifact.file}. Extract again or restore the original file before preparing`);
  return bytes;
}
async function atomic(fs: HandlerFs, file: string, data: string) {
  const temporary = `${file}.${randomUUID()}.next`;
  try { await writeExclusive(fs, temporary, data); await fs.rename(temporary, file); }
  catch (error) { if (!alreadyExists(error)) await finalize(fs, clean => clean.unlink(temporary)).catch(() => {}); throw error; }
}
function dimensions(width: number, height: number, maxSize: number) {
  assert(Number.isFinite(maxSize) && maxSize > 2 * STICKERPIX.border, "maxSize must exceed the 0.16-inch cut border");
  const scale = (maxSize - 2 * STICKERPIX.border) / Math.max(width, height);
  return { width: width * scale, height: height * scale };
}
function optionsValid(options: StickerOptions) {
  if (options.name !== undefined) assert(typeof options.name === "string" && options.name.trim(), "A project name is required");
  if (options.maxSize !== undefined) dimensions(1, 1, options.maxSize);
  if (options.quantity !== undefined) assert(Number.isSafeInteger(options.quantity) && options.quantity >= 1 && options.quantity <= MAX_STICKER_COPIES, "quantity must be a positive supported array length (at most 4294967295)");
  if (options.keepUpright !== undefined) assert(typeof options.keepUpright === "boolean", "keepUpright must be boolean");
}
function validate(manifest: StickerManifest) {
  assert(manifest?.version === 1 && Array.isArray(manifest.images) && manifest.images.length && Array.isArray(manifest.reviews), "Expected an extracted sticker manifest (version 1)");
  optionsValid(manifest);
  assert(typeof manifest.name === "string" && manifest.name.trim() && typeof manifest.keepUpright === "boolean", "Manifest needs name and keepUpright");
  dimensions(1, 1, manifest.maxSize);
  const files = new Set<string>();
  let copies = 0;
  for (const item of manifest.images) {
    assert(typeof item.name === "string" && item.name.trim() && Number.isSafeInteger(item.quantity) && item.quantity >= 0 && item.quantity <= MAX_STICKER_COPIES, "Every sticker needs a name and supported nonnegative array quantity (at most 4294967295)");
    copies += item.quantity;
    assert(copies <= MAX_STICKER_COPIES, "Total sticker quantity exceeds the supported array length (4294967295)");
    assert(!files.has(item.file), "Sticker crop filenames must be unique"); files.add(item.file);
    assert([item.pixelWidth, item.pixelHeight].every(n => Number.isSafeInteger(n) && n > 0), "Invalid crop pixel dimensions");
    if (!item.quantity) continue;
    assert([item.width, item.height].every(n => Number.isFinite(n) && n >= STICKERPIX.minItemSize),
      `${item.name}: both artwork sides must be at least ${STICKERPIX.minItemSize} inches. Adjust size or set quantity to 0`);
    assert(Math.max(item.width, item.height) + 2 * STICKERPIX.border <= manifest.maxSize + 1e-7, `${item.name}: exceeds maxSize including border`);
    const outerWidth = item.width + 2 * STICKERPIX.border, outerHeight = item.height + 2 * STICKERPIX.border;
    const availableWidth = STICKERPIX.width - 2 * STICKERPIX.inset, availableHeight = STICKERPIX.height - 2 * STICKERPIX.inset;
    assert((outerWidth <= availableWidth && outerHeight <= availableHeight) ||
      (!manifest.keepUpright && outerHeight <= availableWidth && outerWidth <= availableHeight), `${item.name}: does not fit the sheet`);
    assert(Math.abs(item.width / item.height - item.pixelWidth / item.pixelHeight) < 1e-6, `${item.name}: artwork aspect ratio changed`);
    const hasReference = item.imageId !== undefined || item.imageUuid !== undefined;
    assert(!hasReference || (Number.isSafeInteger(item.imageId) && item.imageId! < 0 && typeof item.imageUuid === "string" && item.imageUuid.trim()), "Uploads need imageId and imageUuid from the same receipt");
    assert(!item.uploading || hasReference, `${item.name}: upload outcome is unknown. Reconcile the image library and enter its imageId/imageUuid before resuming. Do not blindly retry`);
  }
  assert(manifest.images.some(i => i.quantity > 0), "Select at least one sticker (quantity > 0)");
}
function inputs(manifest: StickerManifest) {
  return digest({ name: manifest.name, maxSize: manifest.maxSize, keepUpright: manifest.keepUpright, source: manifest.source,
    reviews: manifest.reviews, warnings: manifest.warnings, account: manifest.account,
    images: manifest.images.map(({ uploading: _, ...image }) => image) });
}
function approval(prepared: NonNullable<StickerManifest["prepared"]>) {
  return digest({ inputs: prepared.inputs, sheets: prepared.sheets.map(({ file, sha256, preview, report, artworkHash }) => ({ file, sha256, preview, report, artworkHash })) });
}
function summary(file: string, manifest: StickerManifest) {
  return { manifest: file, name: manifest.name, warnings: manifest.warnings,
    reviews: manifest.reviews.map(r => artifactPath(file, r.file)),
    images: manifest.images.map(i => ({ name: i.name, file: artifactPath(file, i.file), width: i.width, height: i.height, quantity: i.quantity, warnings: i.warnings })),
    approval: manifest.prepared?.approval,
    sheets: manifest.prepared?.sheets.map(s => ({ file: artifactPath(file, s.file), preview: artifactPath(file, s.preview.file), report: s.report,
      canvasId: s.saved?.canvasId, url: s.url })) ?? [] };
}

export async function extractStickers(fs: HandlerFs, file: string, destination: string, options: StickerOptions = {}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  optionsValid(options);
  assert(fs.readBytes && fs.mkdir && fs.rm, "The filesystem adapter must support binary files and directories");
  await noSymlinks(fs, file); await noSymlinks(fs, dirname(destination));
  const bytes = await fs.readBytes(file), sha256 = hash(bytes);
  await fs.mkdir(destination);
  try {
    await fs.writeFile(join(destination, "source.png"), bytes, { flag: "wx" });
    // Custom filesystem adapters may lend their backing bytes. Only transfer
    // our own copy, never detach the source or the adapter's stored file.
    const result = await extractStickerArtworkInWorker(new Uint8Array(bytes));
    signal?.throwIfAborted();
    const manifest: StickerManifest = { version: 1, name: options.name ?? basename(file, extname(file)), maxSize: options.maxSize ?? 1.2,
      keepUpright: options.keepUpright ?? false, source: { file: "source.png", sha256, width: result.width, height: result.height, background: result.background },
      warnings: result.warnings, images: [], reviews: [] };
    for (const [i, { png, ...image }] of result.images.entries()) {
      signal?.throwIfAborted();
      const name = `sticker-${String(i + 1).padStart(3, "0")}.png`;
      await fs.writeFile(join(destination, name), png, { flag: "wx" });
      manifest.images.push({ ...image, file: name, sha256: hash(png), name: `Sticker ${i + 1}`, quantity: options.quantity ?? 1,
        ...dimensions(image.pixelWidth, image.pixelHeight, manifest.maxSize) });
    }
    for (const [i, png] of result.contactSheets.entries()) {
      signal?.throwIfAborted();
      const name = `review-${i + 1}.png`;
      await fs.writeFile(join(destination, name), png, { flag: "wx" });
      manifest.reviews.push({ file: name, sha256: hash(png) });
    }
    const manifestFile = join(destination, "manifest.json");
    await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2), { flag: "wx" });
    return summary(manifestFile, manifest);
  } catch (error) { await finalize(fs, clean => clean.rm!(destination, { recursive: true })); throw error; }
}

type Persist = (change?: () => void, rollback?: () => void, settling?: boolean) => Promise<void>;
async function locked<T>(fs: HandlerFs, file: string, operation: (manifest: StickerManifest, persist: Persist) => Promise<T>) {
  await noSymlinks(fs, file);
  const lock = `${file}.lock`;
  await fs.writeFile(lock, "", { flag: "wx" });
  try {
    const manifest = JSON.parse(await fs.readFile(file, "utf8")) as StickerManifest;
    let pending = Promise.resolve();
    const persist: Persist = (change, rollback, settling = false) => {
      const write = async () => {
        change?.();
        try {
          const content = JSON.stringify(manifest, null, 2);
          if (settling) await finalize(fs, clean => atomic(clean, file, content));
          else await atomic(fs, file, content);
        } catch (error) { rollback?.(); throw error; }
      };
      pending = pending.then(write, write);
      return pending;
    };
    return await operation(manifest, persist);
  } finally { await finalize(fs, clean => clean.unlink(lock)); }
}

async function owner(client: CricutCloudClient, manifest: StickerManifest) {
  const { userUuid } = await client.getAuth();
  assert(userUuid, "The owning user UUID is required");
  assert(!manifest.account || manifest.account === userUuid, "This workflow belongs to another Cricut account");
  manifest.account = userUuid;
  return client.forAccount(userUuid);
}
// A request with no receipt may have reached the service. Only definite
// client-side HTTP rejections are retried automatically, never lost responses.
function rejected(error: unknown) {
  return error instanceof CricutHttpError && [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status);
}
async function checkInputs(fs: HandlerFs, file: string, manifest: StickerManifest) {
  await readArtifact(fs, file, manifest.source);
  for (const image of manifest.images) await readArtifact(fs, file, image);
  for (const review of manifest.reviews) await readArtifact(fs, file, review);
}
async function checkPrepared(fs: HandlerFs, file: string, manifest: StickerManifest) {
  const prepared = manifest.prepared;
  assert(prepared?.sheets.length && inputs(manifest) === prepared.inputs && approval(prepared) === prepared.approval,
    "The prepared workflow changed. Prepare again and review the new previews before saving");
  const canvases = [], previews = [];
  for (const sheet of prepared.sheets) {
    assert(sheet.report.ok, "Every sheet needs a passing proof");
    assert(typeof sheet.artworkHash === "string" && /^[0-9a-f]{64}$/.test(sheet.artworkHash), "Prepare again to bind approval to the exact cloud artwork");
    canvases.push(decodeCanvas(await readArtifact(fs, file, sheet)));
    previews.push(await readArtifact(fs, file, sheet.preview));
  }
  return { canvases, previews };
}

export async function prepareStickers(client: CricutCloudClient, fs: HandlerFs, file: string, destination?: string, options: StickerOptions = {}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  optionsValid(options);
  if (extname(file).toLowerCase() === ".png") {
    assert(destination, "A new project directory is required for source PNGs");
    file = (await extractStickers(fs, file, destination, options, signal)).manifest;
  } else assert(!destination, "Resume using the extracted manifest without a destination");
  return locked(fs, file, async (manifest, persist) => {
    if (options.name !== undefined) manifest.name = options.name;
    if (options.maxSize !== undefined) {
      manifest.maxSize = options.maxSize;
      for (const image of manifest.images) Object.assign(image, dimensions(image.pixelWidth, image.pixelHeight, options.maxSize));
    }
    if (options.quantity !== undefined) for (const image of manifest.images) image.quantity = options.quantity;
    if (options.keepUpright !== undefined) manifest.keepUpright = options.keepUpright;
    validate(manifest);
    await checkInputs(fs, file, manifest);
    const scoped = await owner(client, manifest);
    signal?.throwIfAborted();
    if (manifest.prepared?.inputs === inputs(manifest) && manifest.prepared.sheets.every(s => s.artworkHash)) {
      const { canvases } = await checkPrepared(fs, file, manifest);
      const fingerprints = artworkFingerprints(await scoped.getStickerPixArtworkForSheets(canvases));
      if (canvases.every((canvas, i) => canvasArtworkHash(canvas, fingerprints) === manifest.prepared!.sheets[i].artworkHash))
        return summary(file, manifest);
    }
    assert(!manifest.prepared?.sheets.some(s => s.saved || s.saving), "This preparation has saved or unresolved projects. Extract into a new directory to make another version");
    const previous = manifest.prepared;
    await persist();
    const selected = manifest.images.filter(i => i.quantity > 0), pending = selected.values();
    const items: StickerPixItem[][] = new Array(selected.length);
    let failed = false, failure: unknown;
    const fail = (error: unknown) => { if (!failed) { failed = true; failure = error; } };
    const tasks = Array.from({ length: Math.min(4, selected.length) }, async () => {
      while (!failed) {
        if (signal?.aborted) { fail(signal.reason); return; }
        const next = pending.next(); if (next.done) return;
        const item = next.value;
        try {
          if (!item.imageId) {
            const png = await readArtifact(fs, file, item);
            try {
              const receipt = await scoped.uploadImage(new Blob([png as Uint8Array<ArrayBuffer>], { type: "image/png" }), item.name, async () => {
                if (failed) throw failure;
                signal?.throwIfAborted();
                try {
                  await persist(() => { if (failed) throw failure; signal?.throwIfAborted(); item.uploading = true; }, () => { delete item.uploading; });
                  if (failed || signal?.aborted) {
                    await persist(() => { delete item.uploading; }, undefined, true);
                    if (failed) throw failure;
                    signal?.throwIfAborted();
                  }
                }
                catch (error) {
                  fail(error);
                  await persist(undefined, undefined, true).catch(() => {});
                  throw error;
                }
              });
              assert(Number.isSafeInteger(receipt.image_id) && receipt.image_id < 0 && typeof receipt.image_uuid === "string" && receipt.image_uuid.trim(), "Invalid upload receipt. Reconcile the image library before retrying");
              await persist(() => { item.imageId = receipt.image_id; item.imageUuid = receipt.image_uuid; delete item.uploading; }, undefined, true);
            } catch (error) {
              fail(error);
              if (rejected(error)) await persist(() => { delete item.uploading; }, undefined, true);
              throw error;
            }
          }
          signal?.throwIfAborted();
          const image = await scoped.getImage(item.imageId!, item.imageUuid!);
          items[selected.indexOf(item)] = Array.from({ length: item.quantity }, () => ({ name: item.name, width: item.width, height: item.height, keepUpright: manifest.keepUpright, image }));
        } catch (error) { fail(error); throw error; }
      }
    });
    const results = await Promise.allSettled(tasks);
    if (failed) throw failure;
    for (const result of results) if (result.status === "rejected") throw result.reason;
    signal?.throwIfAborted();
    const canvases = createStickerPixSheets(manifest.name, items.flat(), manifest.account!);
    const nested = await scoped.nestStickerPix(canvases, manifest.keepUpright);
    signal?.throwIfAborted();
    const sheets: Sheet[] = [], created: string[] = [];
    try {
      const revision = randomUUID();
      for (const [i, canvas] of nested.canvases.entries()) {
        const name = `sheet-${i + 1}-${revision}`, bytes = encodeCanvas(canvas), png = nested.previews[i];
        for (const [suffix, data] of [["pb", bytes], ["png", png]] as const) {
          const output = artifactPath(file, `${name}.${suffix}`);
          await writeExclusive(fs, output, data); created.push(output);
        }
        sheets.push({ artworkHash: nested.artworkHashes?.[i], file: `${name}.pb`, sha256: hash(bytes), preview: { file: `${name}.png`, sha256: hash(png) }, report: nested.reports[i] });
      }
      manifest.prepared = { inputs: inputs(manifest), approval: "", sheets };
      manifest.prepared.approval = approval(manifest.prepared);
      await persist();
    } catch (error) {
      for (const output of created) await finalize(fs, clean => clean.unlink(output)).catch(() => {});
      throw error;
    }
    // Only the prior preparation's generated sheets are superseded, never crops.
    for (const sheet of previous?.sheets ?? []) for (const artifact of [sheet, sheet.preview]) {
      if (/^sheet-\d+-[0-9a-f-]{36}\.(pb|png)$/.test(artifact.file))
        await fs.unlink(artifactPath(file, artifact.file)).catch(() => {});
    }
    return summary(file, manifest);
  });
}

export async function saveStickers(client: CricutCloudClient, fs: HandlerFs, file: string, approved: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return locked(fs, file, async (manifest, persist) => {
    validate(manifest);
    assert(approved && manifest.prepared?.approval === approved, "Pass the approval digest returned by prepare after reviewing its extraction and sheet previews");
    await checkInputs(fs, file, manifest);
    const { canvases, previews } = await checkPrepared(fs, file, manifest);
    const scoped = await owner(client, manifest);
    signal?.throwIfAborted();
    const prepared = manifest.prepared!;
    for (const sheet of prepared.sheets)
      assert(!sheet.saving || sheet.saved, "A project save has an unknown outcome. Reconcile My Stuff and enter its saved canvasId before resuming. Do not blindly retry");
    // Read all approved local artifacts and all current cloud artwork before any
    // create, including later sheets. A stale or missing image blocks the batch.
    const artwork = await scoped.getStickerPixArtworkForSheets(canvases), fingerprints = artworkFingerprints(artwork);
    for (const [i, canvas] of canvases.entries()) assert.equal(canvasArtworkHash(canvas, fingerprints), prepared.sheets[i].artworkHash,
      "Cloud artwork changed since preparation. Prepare again and review new previews before saving");
    for (const [index, sheet] of prepared.sheets.entries()) {
      signal?.throwIfAborted();
      const canvas = canvases[index], preview = previews[index];
      if (!sheet.saved) {
        const ids = new Set(canvas.CanvasRootGraphic!.GraphicContainer!.Children!.map(g => g.GraphicId));
        try {
          const saved = await scoped.createCanvas(canvas, { artwork: artwork.filter(a => ids.has(a.graphicId)), beforeSend: async () => {
            signal?.throwIfAborted();
            try {
              await persist(() => { signal?.throwIfAborted(); sheet.saving = true; }, () => { delete sheet.saving; });
              if (signal?.aborted) {
                await persist(() => { delete sheet.saving; }, undefined, true);
                signal.throwIfAborted();
              }
            }
            catch (error) { await persist(undefined, undefined, true).catch(() => {}); throw error; }
          } });
          assert(typeof saved.canvasId === "string" && saved.canvasId.trim(), "Invalid canvas receipt. Reconcile My Stuff before retrying");
          await persist(() => { sheet.saved = saved; delete sheet.saving; delete sheet.previewSet; delete sheet.url; }, undefined, true);
        } catch (error) {
          if (rejected(error)) await persist(() => { delete sheet.saving; }, undefined, true);
          throw error;
        }
      }
      signal?.throwIfAborted();
      await scoped.verifyCanvas(sheet.saved!.canvasId, canvas);
      signal?.throwIfAborted();
      if (!sheet.previewSet) {
        await scoped.setPreview(sheet.saved!.canvasId, new Blob([preview as Uint8Array<ArrayBuffer>], { type: "image/png" }));
        await persist(() => { sheet.previewSet = true; }, undefined, true);
      }
      signal?.throwIfAborted();
      // Receipts can be reconciled by hand. Resolve the mapping from the verified
      // canvas UUID instead of trusting an unrelated local legacy ID.
      let start: string | undefined, legacyId: number | undefined;
      const seen = new Set<string>();
      do {
        const page = await scoped.listCanvases(start);
        legacyId = page.canvases.find(c => c.canvasId === sheet.saved!.canvasId)?.canvasLegacyId;
        if (legacyId) break;
        start = page.nextStart || undefined;
        assert(!start || !seen.has(start), "Cricut returned a repeating canvas page");
        if (start) seen.add(start);
      } while (start);
      assert(legacyId, "Saved canvas is not listed yet. Resume save to resolve its project link");
      const url = projectUrl(await scoped.getProjectId(legacyId));
      await persist(() => { sheet.saved!.legacyCanvasId = legacyId; sheet.url = url; }, undefined, true);
    }
    return { ...summary(file, manifest), verified: true as const };
  });
}
