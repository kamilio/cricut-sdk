import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryFuseFileSystem, readFuseFile, writeFuseFile } from '@poe-platform/safe-fs/core';
import { Shell } from '@poe-platform/safe-bash';
import { baseAgentCommands } from '@poe-platform/safe-bash/registry';
import { toolcraftCommands } from 'toolcraft/safe-bash';
import { createRoot, CricutCloudClient, decodeCanvas, encodeCanvas, graphicGroup, CANVAS_MEDIA_TYPE } from '../dist/index.js';

test('the Cricut CLI reads and writes binary project files inside safe-bash memory', async () => {
  const fs = createMemoryFuseFileSystem();
  await writeFuseFile(fs, '/source.json', new TextEncoder().encode(JSON.stringify({ CanvasName: 'Memory only' })));
  const shell = new Shell({ fs, cwd: '/', env: {} }).use(toolcraftCommands(createRoot()));
  try {
    const encoded = await shell.exec('cricut native encode source.json project.pb --output json');
    assert.equal(encoded.exitCode, 0, encoded.stderr);
    assert.equal(decodeCanvas(await readFuseFile(fs, '/project.pb')).CanvasName, 'Memory only');
    const decoded = await shell.exec('cricut native decode project.pb --destination rebuilt.json --output json');
    assert.equal(decoded.exitCode, 0, decoded.stderr);
    assert.equal(JSON.parse(new TextDecoder().decode(await readFuseFile(fs, '/rebuilt.json'))).CanvasName, 'Memory only');
    assert.equal((await shell.exec('cricut native encode source.json project.pb')).exitCode, 1);
  } finally { await shell.dispose(); await fs.destroy(); }
});

test('upload sends the original PNG bytes from the virtual filesystem', async () => {
  const fs = createMemoryFuseFileSystem();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');
  await writeFuseFile(fs, '/art.png', png);
  let uploads = 0;
  const client = new CricutCloudClient({ getAuth: () => ({ accessToken: 'fixture' }), fetch: async (_url, init) => {
    assert.deepEqual(Buffer.from(await init.body.get('image').arrayBuffer()), png);
    uploads++;
    return Response.json({ image_id: -1, image_uuid: 'fixture' });
  } });
  const shell = new Shell({ fs, cwd: '/', env: {} }).use(toolcraftCommands(createRoot(client)));
  try {
    const result = await shell.exec('cricut images upload art.png --output json');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(uploads, 1);
  } finally { await shell.dispose(); await fs.destroy(); }
});

test('virtual canvas updates read the original baseline, reject stale edits and verify writes', async () => {
  const fs = createMemoryFuseFileSystem();
  const original = { CanvasName: 'Original', CanvasRootGraphic: graphicGroup('art', []) };
  const edited = { ...original, CanvasName: 'Edited' };
  let stored = original, writes = 0;
  const client = new CricutCloudClient({ allowNativeHelper: false, getAuth: () => ({ accessToken: 'fixture' }), fetch: async (_url, init) => {
    if (init.method === 'PUT') {
      assert.equal(init.headers.get('If-Match'), '"revision"');
      stored = decodeCanvas(init.body); writes++;
      return new Response(null, { status: 204 });
    }
    return new Response(encodeCanvas(stored), { headers: { 'Content-Type': CANVAS_MEDIA_TYPE, ETag: '"revision"' } });
  } });
  const shell = new Shell({ fs, cwd: '/', env: {} }).use(baseAgentCommands()).use(toolcraftCommands(createRoot(client)));
  try {
    assert.equal((await shell.exec('mkdir /work')).exitCode, 0);
    await writeFuseFile(fs, '/work/original.pb', encodeCanvas(original));
    await writeFuseFile(fs, '/work/edited.json', new TextEncoder().encode(JSON.stringify(edited)));
    const command = 'cd /work; cricut canvases update saved edited.json --expected original.pb --output json';
    const result = await shell.exec(command);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { canvasId: 'saved', verified: true, atomic: false });
    assert.equal(writes, 1);
    const stale = await shell.exec(command);
    assert.notEqual(stale.exitCode, 0);
    assert.match(stale.stderr, /changed since/);
    assert.equal(writes, 1);
    assert.deepEqual(Buffer.from(await readFuseFile(fs, '/work/original.pb')), encodeCanvas(original));
  } finally { await shell.dispose(); await fs.destroy(); }
});
