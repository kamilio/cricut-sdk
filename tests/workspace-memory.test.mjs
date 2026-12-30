import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('disposed workspaces release shell variables while the workspace remains referenced', async () => {
  await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { setImmediate } from 'node:timers/promises';
    import { Shell } from '@poe-platform/safe-bash/shell';
    import { Workspace } from './dist/workspace.js';
    import { CricutCloudClient } from './dist/client.js';

    const workspaces = [];
    const states = [];
    for (let i = 0; i < 3; i++) {
      const workspace = new Workspace(new CricutCloudClient());
      workspaces.push(workspace);
      await workspace.write('/payload', new TextEncoder().encode('x'.repeat(1024 * 1024)));
      let result = await workspace.exec('PAYLOAD=$(cat /payload); rm /payload');
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(result.state);
      states.push(new WeakRef(result.state));
      result = undefined;
    }
    await setImmediate();
    global.gc();
    assert.ok(states.every(state => state.deref()), 'live sessions must preserve shell state');
    await Promise.all(workspaces.slice(0, 2).map(workspace => workspace.dispose()));
    const dispose = Shell.prototype.dispose;
    Shell.prototype.dispose = async function () {
      await dispose.call(this);
      throw new Error('fixture teardown failure');
    };
    try {
      await assert.rejects(workspaces[2].dispose(), /fixture teardown failure/);
    } finally {
      Shell.prototype.dispose = dispose;
    }
    await setImmediate();
    global.gc();
    assert.ok(states.every(state => !state.deref()), 'disposed workspaces retained shell state');
    for (const workspace of workspaces) {
      await assert.rejects(workspace.exec('echo closed'), /closed/);
    }
  `], { cwd: new URL('..', import.meta.url), timeout: 30_000 });
});
