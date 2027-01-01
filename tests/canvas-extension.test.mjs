import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryFs } from 'toolcraft/testing';
import { createMemoryFuseFileSystem, writeFuseFile } from '@poe-platform/safe-fs/core';
import { Shell } from '@poe-platform/safe-bash';
import { toolcraftCommands } from 'toolcraft/safe-bash';
import { createCricutSDK, createRoot, CricutCloudClient, encodeCanvas, graphicGroup, CANVAS_MEDIA_TYPE } from '../dist/index.js';

const canvas = { CanvasName: 'JSON extension', CanvasRootGraphic: graphicGroup('art', []) };
const json = JSON.stringify(canvas);
const options = {
  getAuth: () => ({ accessToken: 'fixture' }),
  fetch: async () => new Response(encodeCanvas(canvas), { headers: { 'Content-Type': CANVAS_MEDIA_TYPE } }),
};

test('SDK canvas reads accept lowercase, uppercase and mixed-case JSON extensions', async () => {
  const fs = createMemoryFs({ '/canvas.json': json, '/canvas.JSON': json, '/canvas.JsOn': json });
  const sdk = createCricutSDK({ ...options, fs });
  for (const file of ['/canvas.json', '/canvas.JSON', '/canvas.JsOn']) {
    assert.deepEqual(await sdk.canvases.verify({ id: 'saved', file }), { ok: true, canvasId: 'saved' });
  }
});

test('Safe Bash canvas reads accept identical JSON regardless of extension case', async () => {
  const fs = createMemoryFuseFileSystem();
  const shell = new Shell({ fs, cwd: '/', env: {} }).use(toolcraftCommands(createRoot(new CricutCloudClient(options))));
  try {
    for (const file of ['/canvas.json', '/canvas.JSON', '/canvas.JsOn']) {
      await writeFuseFile(fs, file, Buffer.from(json));
      const result = await shell.exec(`cricut canvases verify saved ${file} --output json`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { ok: true, canvasId: 'saved' });
    }
  } finally { await shell.dispose(); await fs.destroy(); }
});
