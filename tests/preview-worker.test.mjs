import assert from 'node:assert/strict';
import test from 'node:test';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import { renderStickerPixInWorker } from '../dist/preview-worker.js';
import { renderStickerPix } from '../dist/preview.js';
import { createStickerPixSheets } from '../dist/stickerpix.js';
import { graphicGroup } from '../dist/native.js';
import { currentCall } from '../dist/logging.js';

function fixture(count = 1) {
  const png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>').render().asPng();
  const image = { ImageRootGraphic: graphicGroup('image', [{ GraphicId: 'layer', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerData: Buffer.from('encrypted'), LayerNativeSize: { Width: 32, Height: 32 },
      LayerFill: { FillType: 2, FillRule: 2, FillBitmap: { PrintMetaData: { FillSize: { Width: 32, Height: 32 } } } } } }]) };
  const canvas = createStickerPixSheets('Worker proof', Array.from({ length: count }, (_, i) => ({ name: `Square ${i}`, image, width: .2, height: .2 })), 'fixture')[0];
  return { canvas, artwork: canvas.CanvasRootGraphic.GraphicContainer.Children.map(g => ({ graphicId: g.GraphicId, png, cutPath: 'M0 0L32 0L32 32L0 32Z' })) };
}
function observeWorker(t, inspect) {
  const Worker = workerThreads.Worker;
  t.mock.method(workerThreads, 'Worker', function (...args) {
    const worker = new Worker(...args);
    inspect(worker, args[1]);
    return worker;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('worker preserves output bytes and Buffer API, stays asynchronous and exits before returning', async t => {
  const f = fixture(), expected = renderStickerPix(f.canvas, f.artwork), input = Buffer.from(f.artwork[0].png);
  let worker, exited = false, ticks = 0;
  observeWorker(t, (spawned, options) => {
    worker = spawned;
    assert.deepEqual(options.execArgv, []);
    assert.deepEqual(options.env, {});
    assert.equal(options.stdout, true); assert.equal(options.stderr, true);
    spawned.once('exit', () => { exited = true; });
  });
  const timer = setInterval(() => ticks++, 1);
  try {
    const result = await renderStickerPixInWorker(f.canvas, f.artwork);
    assert.ok(Buffer.isBuffer(result.png));
    assert.deepEqual(result, expected);
    assert.deepEqual(f.artwork[0].png, input, 'Buffer input was detached or changed');
  } finally { clearInterval(timer); }
  assert.ok(ticks > 0); assert.ok(exited); assert.equal(worker.threadId, -1);
});

test('transfers each full owned Uint8Array buffer once even when artwork shares it', async () => {
  const f = fixture(2), expected = renderStickerPix(f.canvas, f.artwork);
  const owned = new Uint8Array(f.artwork[0].png);
  for (const entry of f.artwork) entry.png = new Uint8Array(owned.buffer);
  const pending = renderStickerPixInWorker(f.canvas, f.artwork);
  assert.equal(owned.byteLength, 0);
  assert.deepEqual(await pending, expected);
});

test('partial and explicitly untransferable Uint8Arrays retain caller ownership', async () => {
  const f = fixture(), source = f.artwork[0].png;
  const backing = new Uint8Array(source.length + 2); backing.set(source, 1);
  const partial = backing.subarray(1, -1), marked = new Uint8Array(source);
  workerThreads.markAsUntransferable(marked.buffer);
  for (const png of [partial, marked]) {
    f.artwork[0].png = png;
    await renderStickerPixInWorker(f.canvas, f.artwork);
    assert.deepEqual(Buffer.from(png), source);
  }
});

for (const [name, alias] of [
  ['Buffer', bytes => Buffer.from(bytes.buffer)],
  ['partial', bytes => bytes.subarray(0, -1)],
  ['subclass', bytes => new (class extends Uint8Array {})(bytes.buffer)]
]) test(`borrowed ${name} aliases prevent transferring their shared backing buffer`, async () => {
  for (const reversed of [false, true]) {
    const f = fixture(2), source = f.artwork[0].png, owned = new Uint8Array(source);
    const borrowed = alias(owned), length = borrowed.byteLength;
    const inputs = reversed ? [borrowed, owned] : [owned, borrowed];
    f.artwork.forEach((entry, i) => { entry.png = inputs[i]; });
    const pending = renderStickerPixInWorker(f.canvas, f.artwork);
    // The partial alias intentionally truncates its PNG. Ownership must also
    // survive failed rendering, regardless of which alias appears first.
    if (name === 'partial') await assert.rejects(pending);
    else assert.equal((await pending).report.ok, true);
    assert.equal(owned.byteLength, source.length);
    assert.equal(borrowed.byteLength, length);
    assert.deepEqual(Buffer.from(owned), source);
    assert.deepEqual(Buffer.from(borrowed), source.subarray(0, length));
  }
});

test('render errors preserve assertion details and wait for worker exit', async t => {
  const f = fixture(); let expected, worker;
  try { renderStickerPix(f.canvas, []); } catch (error) { expected = error; }
  observeWorker(t, spawned => { worker = spawned; });
  await assert.rejects(renderStickerPixInWorker(f.canvas, []), error => {
    for (const key of ['name', 'message', 'code', 'actual', 'expected', 'operator', 'generatedMessage']) assert.deepEqual(error[key], expected[key]);
    assert.equal(worker.threadId, -1);
    return true;
  });
});

test('unexpected worker exit rejects after termination', async t => {
  let worker;
  observeWorker(t, spawned => { worker = spawned; spawned.postMessage = () => { void spawned.terminate(); }; });
  await assert.rejects(renderStickerPixInWorker({}, []), /Preview renderer exited without a result/);
  assert.equal(worker.threadId, -1);
});

test('uncloneable input rejects and terminates the worker', async t => {
  let worker;
  observeWorker(t, spawned => { worker = spawned; });
  await assert.rejects(renderStickerPixInWorker({ invalid: () => {} }, []), { name: 'DataCloneError' });
  assert.equal(worker.threadId, -1);
});

test('falsey serialization errors survive termination', async t => {
  let worker;
  observeWorker(t, spawned => { worker = spawned; });
  const canvas = Object.defineProperty({}, 'fixture', { enumerable: true, get() { throw undefined; } });
  await renderStickerPixInWorker(canvas, []).then(
    () => assert.fail('serialization should reject'),
    error => assert.equal(error, undefined)
  );
  assert.equal(worker.threadId, -1);
});

test('metrics label shared process resources and correlate only MCP calls', async t => {
  const lines = [];
  t.mock.method(console, 'info', line => lines.push(JSON.parse(line)));
  const f = fixture();
  await assert.rejects(renderStickerPixInWorker(f.canvas, []));
  assert.equal(lines.length, 0);
  await currentCall.run('preview-fixture-call', () => renderStickerPixInWorker(f.canvas, f.artwork));
  const metric = lines[0];
  assert.equal(metric.event, 'preview.render'); assert.equal(metric.callId, 'preview-fixture-call');
  assert.equal(metric.outcome, 'success'); assert.ok(metric.durationMs > 0); assert.ok(metric.rendererDurationMs > 0);
  assert.ok(metric.processCpuUsageMicros.user > 0); assert.ok(metric.processPeakRssKiB > 0); assert.ok(metric.processMemory.rss > 0);
  for (const key of ['rendererCpuUsageMicros', 'rendererPeakRssKiB', 'rendererMemory', 'canvas', 'artwork', 'png']) assert.equal(metric[key], undefined);
  await assert.rejects(currentCall.run('preview-failure-call', () => renderStickerPixInWorker(f.canvas, [])));
  assert.equal(lines[1].callId, 'preview-failure-call'); assert.equal(lines[1].outcome, 'error');
});

test('bundled worker retains compatibility decoder errors for malformed PNGs', async () => {
  const f = fixture();
  const broken = Buffer.from(f.artwork[0].png);
  broken[broken.length - 1] ^= 1;
  f.artwork[0].png = broken;
  let expected;
  try { renderStickerPix(f.canvas, f.artwork); } catch (error) { expected = error; }
  assert.ok(expected);
  await assert.rejects(renderStickerPixInWorker(f.canvas, f.artwork), error => {
    assert.equal(error.name, expected.name);
    assert.equal(error.message, expected.message);
    return true;
  });
});

test('nesting worker preserves the promised Buffer API for every proof', async () => {
  const { nestStickerPixInWorker } = await import('../dist/preview-worker.js');
  const f = fixture(2), before = Buffer.from(f.artwork[0].png);
  const result = await nestStickerPixInWorker([f.canvas], f.artwork, false);
  assert(result.previews.length > 0);
  assert(result.previews.every(Buffer.isBuffer));
  assert(result.reports.every(report => report.ok));
  assert.deepEqual(f.artwork[0].png, before);
});
