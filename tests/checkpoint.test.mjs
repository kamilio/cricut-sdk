import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, utimes } from 'node:fs/promises';
import { Workspace } from '../dist/workspace.js';
import { CricutCloudClient } from '../dist/client.js';
import { saveCheckpoint, loadCheckpoint } from '../dist/checkpoint.js';

test('encrypted shutdown checkpoint restores files, directories, links and shell state', async () => {
  const directory = await mkdtemp('.cricut-test-checkpoint-');
  const filename = `${directory}/workspace.enc`;
  const key = randomBytes(32);
  const original = new Workspace(new CricutCloudClient());
  let restored;
  try {
    const result = await original.exec('mkdir -p /art/empty /files; printf root-collision > /files/note; printf reserved > /session.json; cd /art; export PROJECT=private; artwork() { printf "$PROJECT"; }; printf secret-artwork > note; ln -s note link; chmod 600 note');
    assert.equal(result.exitCode, 0, result.stderr);
    await original.write('/binary.png', Uint8Array.of(0, 255, 128, 13, 10));
    const largeFile = randomBytes(256 * 1024);
    await original.write('/large.bin', largeFile);
    await saveCheckpoint(original, filename, key);
    const encrypted = await readFile(filename);
    assert.equal(encrypted.includes(Buffer.from('secret-artwork')), false);
    assert.notDeepEqual(encrypted.slice(0, 2), Buffer.from('PK'));
    restored = new Workspace(new CricutCloudClient());
    assert.equal(await loadCheckpoint(restored, filename, key), true);
    assert.equal((await restored.exec('pwd; cat link; printf " %s" "$PROJECT"; test -d /art/empty')).stdout, '/art\nsecret-artwork private');
    assert.equal((await restored.exec('artwork; printf " "; stat -c %a note; test -L link')).stdout, 'private 600\n');
    assert.deepEqual(await restored.read('/binary.png'), Uint8Array.of(0, 255, 128, 13, 10));
    assert.deepEqual(await restored.read('/large.bin'), new Uint8Array(largeFile));
    assert.equal(new TextDecoder().decode(await restored.read('/files/note')), 'root-collision');
    assert.equal(new TextDecoder().decode(await restored.read('/session.json')), 'reserved');
    const invalid = new Workspace(new CricutCloudClient());
    try {
      await assert.rejects(loadCheckpoint(invalid, filename, randomBytes(32)), /decrypt|authentic/i);
      const failing = { archive: async sink => { await sink.write(Buffer.from('partial')); throw new Error('fixture failure'); } };
      await assert.rejects(saveCheckpoint(failing, filename, key), /fixture failure/);
      assert.deepEqual(await readFile(filename), encrypted);
      encrypted[30] ^= 1;
      await writeFile(filename, encrypted);
      await assert.rejects(loadCheckpoint(invalid, filename, key), /decrypt|authentic/i);
      assert.equal((await invalid.exec('test -e /binary.png')).exitCode, 1);
      await writeFile(filename, encrypted.subarray(0, 19));
      await assert.rejects(loadCheckpoint(invalid, filename, key), /decrypt|authentic/i);
    } finally { await invalid.dispose(); }
    await saveCheckpoint(original, filename, key);
    const old = new Date(Date.now() - 31 * 86400000);
    await utimes(filename, old, old);
    const older = new Workspace(new CricutCloudClient());
    try {
      assert.equal(await loadCheckpoint(older, filename, key), true);
      assert.equal(new TextDecoder().decode(await older.read('/art/note')), 'secret-artwork');
      assert.deepEqual(await older.read('/large.bin'), new Uint8Array(largeFile));
      assert.equal((await older.exec('artwork')).stdout, 'private');
      assert.ok((await readFile(filename)).length > 0);
    } finally { await older.dispose(); }
  } finally { await original.dispose(); await restored?.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test('empty workspace checkpoint can be restored', async () => {
  const directory = await mkdtemp('.cricut-test-checkpoint-');
  const key = randomBytes(32);
  const original = new Workspace(new CricutCloudClient());
  const restored = new Workspace(new CricutCloudClient());
  try {
    await saveCheckpoint(original, `${directory}/empty.enc`, key);
    assert.equal(await loadCheckpoint(restored, `${directory}/empty.enc`, key), true);
    assert.equal((await restored.exec('pwd')).stdout, '/\n');
  } finally { await original.dispose(); await restored.dispose(); await rm(directory, { recursive: true, force: true }); }
});
