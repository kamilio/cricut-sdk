import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { Workspace } from '../dist/workspace.js';
import { CricutCloudClient } from '../dist/client.js';

test('workspace retains files, cwd and variables while isolating other workspaces', async () => {
  const a = new Workspace(new CricutCloudClient());
  const b = new Workspace(new CricutCloudClient());
  try {
    assert.equal((await a.exec('mkdir art; cd art; export TITLE=hello; echo "$TITLE" > note.txt')).exitCode, 0);
    assert.equal((await a.exec('pwd; cat note.txt; echo "$TITLE"')).stdout, '/art\nhello\nhello\n');
    assert.equal((await b.exec('test -e /art/note.txt')).exitCode, 1);
    const json = await a.exec('printf \'{"name":"cricut"}\' | jq -r .name');
    assert.equal(json.exitCode, 0, json.stderr);
    assert.equal(json.stdout, 'cricut\n');
    for (const command of ['cricut auth login', 'cricut paths encrypt file.json', 'cricut stickers preview --help', 'cricut stickers nest --help', 'cricut native status', 'cat /etc/passwd']) {
      assert.notEqual((await a.exec(command)).exitCode, 0);
    }
    const schema = await a.exec('cricut api schema CanvasBody --output json');
    assert.equal(schema.exitCode, 0, schema.stderr);
    assert(JSON.parse(schema.stdout).schema.fields.CanvasName);
    await a.write('/original.bin', Uint8Array.of(0, 255, 128));
    assert.deepEqual(await a.read('/original.bin'), Uint8Array.of(0, 255, 128));
    await assert.rejects(a.write('/original.bin', new Uint8Array()), /exist/i);
  } finally { await Promise.all([a.dispose(), b.dispose()]); }
});

test('ImageMagick creates, resizes and identifies real PNG artwork entirely in memory', async () => {
  const workspace = new Workspace(new CricutCloudClient());
  try {
    const result = await workspace.exec('magick -size 120x80 xc:none -fill red -draw "circle 40,40 40,10" /art.png && magick /art.png -resize 50% /small.png && identify -format "%wx%h" /small.png');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '60x40');
    assert.deepEqual((await workspace.read('/small.png')).slice(0, 8), Uint8Array.of(137,80,78,71,13,10,26,10));
  } finally { await workspace.dispose(); }
});

test('workspace releases completed reads and disposes command workers', () => {
  const result = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Workspace } from './dist/workspace.js';
    import { CricutCloudClient } from './dist/client.js';
    const workspace = new Workspace(new CricutCloudClient());
    try {
      await workspace.write('/data', new Uint8Array(1024 * 1024));
      let bytes = await workspace.read('/data');
      const reference = new WeakRef(bytes);
      bytes = undefined;
      await new Promise(resolve => setImmediate(resolve));
      global.gc();
      assert.equal(reference.deref(), undefined, 'the command queue retained the last file read');
      for (let i = 0; i < 3; i++) {
        const result = await workspace.exec('printf 1 | jq .; printf artwork | grep art; magick -size 16x16 xc:red /art.png');
        assert.equal(result.exitCode, 0, result.stderr);
      }
      await assert.rejects(workspace.read('/missing'));
      assert.equal((await workspace.exec('echo recovered')).stdout, 'recovered\\n');
    } finally { await workspace.dispose(); }
    await assert.rejects(workspace.exec('echo closed'), /closed/);
    await assert.rejects(workspace.read('/data'), /closed/);
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
