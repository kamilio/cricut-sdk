import { createCricutSDK, CricutCloudClient, type CanvasPage, type Canvas } from '../dist/index.js';
const sdk = createCricutSDK();
const listed: Promise<CanvasPage> = sdk.canvases.list({});
async function paginate() {
  const page = await sdk.canvases.list({});
  if (page.nextStart) await sdk.canvases.list({ start: page.nextStart });
}
const canvas: Promise<Canvas> = new CricutCloudClient().getCanvas('canvas-id');
const link: Promise<{ url: string }> = sdk.projects.link({ id: 'project-id' });
const deleted: Promise<{ projectId: string; deleted: boolean }> = sdk.projects.delete({ id: 'project-id' });
const paths: Promise<string[] | { output: string }> = sdk.paths.encrypt({ file: 'paths.json' });
const encoded: Promise<{ output: string }> = sdk.native.encode({ file: 'canvas.json', destination: 'canvas.pb' });
const stickerSheets = sdk.stickers.build({ file: 'manifest.json', destination: 'sheets' });
const stickerCheck = sdk.stickers.check({ file: 'sheets/sheet-1.pb' });
const stickerPreview = sdk.stickers.preview({ file: 'sheets/sheet-1.pb', destination: 'proof.png' });
const stickerReplacement = sdk.stickers.replace({ file: 'sheet.pb', destination: 'revised.pb', graphicId: 'sticker',
  imageId: -123, imageUuid: 'upload', name: 'New sticker', maxSize: 1.2 });
// @ts-expect-error Replacements require an explicit maximum outer side.
sdk.stickers.replace({ file: 'sheet.pb', destination: 'revised.pb', graphicId: 'sticker', imageId: -123, imageUuid: 'upload', name: 'New sticker' });
// @ts-expect-error StickerPix builds require a new output directory.
sdk.stickers.build({ file: 'manifest.json' });
// @ts-expect-error An image ID must be numeric.
sdk.images.get({ id: '12', uuid: 'image-uuid' });
// @ts-expect-error A resource ID is required.
sdk.canvases.get({});
// @ts-expect-error Unknown commands must not typecheck.
sdk.canvases.nonexistent({});
// @ts-expect-error Native encoding requires a destination file.
sdk.native.encode({ file: 'canvas.json' });
void listed; void canvas; void link; void paths; void encoded; void paginate;

const nestedSheets = sdk.stickers.nest({ file: 'nest.json', destination: 'nested' });
const extracted = sdk.stickers.extract({ file: 'art.png', destination: 'stickers', maxSize: 1.2 });
const prepared = sdk.stickers.prepare({ file: 'art.png', destination: 'stickers', quantity: 2, keepUpright: true });
const resumed = sdk.stickers.prepare({ file: 'stickers/manifest.json' });
const savedStickers = sdk.stickers.save({ file: 'stickers/manifest.json', approve: 'reviewed-digest' });
// @ts-expect-error Saving requires explicit approval of prepared previews.
sdk.stickers.save({ file: 'stickers/manifest.json' });
const guardedUpdate = sdk.canvases.update({ id: 'canvas', file: 'edited.pb', expected: 'original.pb' });
// @ts-expect-error Updates require the original baseline.
sdk.canvases.update({ id: 'canvas', file: 'edited.pb' });
