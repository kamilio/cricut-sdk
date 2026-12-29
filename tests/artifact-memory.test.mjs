import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

test('expired downloads release their bytes without another request', () => {
  const result = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import { setImmediate } from 'node:timers/promises';
    import { createWorkspaceTools } from './dist/mcp.js';
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const tools = createWorkspaceTools('https://example.test/mcp');
    let reference;
    const workspace = { async read() {
      const bytes = new Uint8Array(1024 * 1024);
      reference = new WeakRef(bytes);
      return bytes;
    } };
    try {
      await tools.root.children.find(command => command.name === 'export').handler({ params: { path: '/art.bin' }, workspace });
      mock.timers.tick(10 * 60_000 + 1);
      for (let i = 0; i < 5; i++) { await setImmediate(); global.gc(); }
      assert.equal(reference.deref() === undefined, true, 'expired artifact is still retained');
    } finally { tools.clear(); mock.timers.reset(); }
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
});
