import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PNG } from 'pngjs';
import { CricutCloudClient, IMAGE_MEDIA_TYPE } from '../dist/client.js';
import { encodeNative } from '../dist/native.js';
import { prepareStickers } from '../dist/sticker-workflow.js';

const file = '/fixture/manifest.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const image = new PNG({ width: 8, height: 8 });
image.data.fill(255);
const png = PNG.sync.write(image);
const auth = { accessToken: 'fixture-token', userUuid: 'owner' };

function fixture(quantities = [1], crop = png) {
  const manifest = { version: 1, name: 'Upload audit', maxSize: 1.2, keepUpright: false,
    source: { file: 'source.png', sha256: hash(png), width: 8, height: 8, background: 'transparent' },
    warnings: [], reviews: [], images: quantities.map((quantity, i) => ({
      file: `crop-${i}.png`, sha256: hash(crop), name: `Sticker ${i}`, quantity,
      pixelWidth: 8, pixelHeight: 8, width: 1.04, height: 1.04, warnings: []
    })) };
  const files = new Map([[file, JSON.stringify(manifest)], ['/fixture/source.png', png]]);
  for (const item of manifest.images) files.set(`/fixture/${item.file}`, crop);
  const fs = {
    lstat: async () => ({ isSymbolicLink: () => false }),
    readFile: async path => { assert(files.has(path), path); return files.get(path); },
    readBytes: async path => { assert(files.has(path), path); return files.get(path); },
    writeFile: async (path, data, options) => {
      if (options?.flag === 'wx' && files.has(path)) throw Object.assign(Error(`EEXIST ${path}`), { code: 'EEXIST' });
      files.set(path, data);
    },
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: async path => { files.delete(path); }
  };
  return { fs, files, read: () => JSON.parse(files.get(file)) };
}

// Stop at the native-image read after a successful upload. These tests exercise
// upload persistence without invoking layout, nesting, or rendering workers.
function cloud(getAuth = () => auth) {
  const uploads = [];
  const client = new CricutCloudClient({ getAuth, fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/imagegenerator/v3/uploads/images') {
      uploads.push(init.body.get('image').name);
      return Response.json({ image_id: -uploads.length, image_uuid: `image-${uploads.length}` });
    }
    assert(path.startsWith('/canvas/v5/images/'), path);
    return new Response(null, { status: 503 });
  } });
  return { client, uploads };
}

for (const [name, rejectedAuth, message] of [
  ['account switch', () => ({ ...auth, userUuid: 'different' }), /account changed/],
  ['expired token', () => ({ ...auth, expiresAt: 1 }), /session expired/],
  ['missing token', () => ({ ...auth, accessToken: '' }), /access token is missing/],
  ['auth provider rejection', () => { throw Error('auth unavailable'); }, /auth unavailable/]
]) {
  test(`pre-dispatch ${name} leaves no unknown upload and permits retry`, async () => {
    const f = fixture();
    let lookups = 0, restored = false;
    const api = cloud(() => ++lookups === 1 || restored ? auth : rejectedAuth());
    await assert.rejects(prepareStickers(api.client, f.fs, file), message);
    assert.equal(api.uploads.length, 0);
    assert(!f.read().images[0].uploading);
    restored = true;
    await assert.rejects(prepareStickers(api.client, f.fs, file), /HTTP 503/);
    assert.deepEqual(api.uploads, ['Sticker 0']);
    assert.equal(f.read().images[0].imageId, -1);
    assert(!f.read().images[0].uploading);
  });
}

for (const [name, crop, message] of [
  ['invalid PNG', Buffer.from('not a PNG'), /PNG/],
  ['fully transparent PNG', PNG.sync.write(new PNG({ width: 8, height: 8 })), /visible pixels|transparent/]
]) {
  test(`pre-dispatch ${name} leaves no unknown upload and permits retry`, async () => {
    const f = fixture([1], crop), api = cloud();
    await assert.rejects(prepareStickers(api.client, f.fs, file), message);
    assert.equal(api.uploads.length, 0);
    assert(!f.read().images[0].uploading);
    // Repair the fixture and its hash, preserving the journal left by the failure.
    const manifest = f.read();
    manifest.images[0].sha256 = hash(png);
    f.files.set('/fixture/crop-0.png', png);
    f.files.set(file, JSON.stringify(manifest));
    await assert.rejects(prepareStickers(api.client, f.fs, file), /HTTP 503/);
    assert.deepEqual(api.uploads, ['Sticker 0']);
    assert.equal(f.read().images[0].imageId, -1);
    assert(!f.read().images[0].uploading);
  });
}

test('failed marker write cannot poison another worker snapshot or block retry', { timeout: 5000 }, async t => {
  const f = fixture([1, 1]), rename = f.fs.rename, bothUploaded = Promise.withResolvers();
  const uploads = [];
  let failed = false, retrying = false;
  t.after(() => bothUploaded.resolve());
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/imagegenerator/v3/uploads/images') {
      uploads.push(init.body.get('image').name);
      if (new Set(uploads).size === 2) bothUploaded.resolve();
      return Response.json({ image_id: -uploads.length, image_uuid: `image-${uploads.length}` });
    }
    assert(path.startsWith('/canvas/v5/images/'), path);
    // On retry, an existing receipt's GET must not fail before the previously
    // unsent image reaches POST. Otherwise stop-on-error correctly skips it.
    if (retrying) await bothUploaded.promise;
    return new Response(null, { status: 503 });
  } });
  f.fs.rename = async (from, to) => {
    const next = JSON.parse(f.files.get(from));
    if (!failed && next.images[0].uploading && !next.images[1].uploading) {
      failed = true;
      throw Object.assign(Error('EIO upload marker'), { code: 'EIO' });
    }
    await rename(from, to);
  };
  await assert.rejects(prepareStickers(client, f.fs, file), /EIO upload marker/);
  assert(failed, 'the first marker write must fail');
  assert(!uploads.includes('Sticker 0'), 'a failed marker cannot authorize a POST');
  for (const item of f.read().images) assert(!item.uploading, `${item.name} has no ambiguous request`);
  retrying = true;
  await assert.rejects(prepareStickers(client, f.fs, file), /HTTP 503/);
  assert.equal(uploads.filter(name => name === 'Sticker 0').length, 1);
  assert.equal(uploads.filter(name => name === 'Sticker 1').length, 1, 'retain any successful sibling receipt');
});

test('request timeout starts after upload marker persistence', { timeout: 5000 }, async () => {
  const f = fixture(), rename = f.fs.rename;
  let delayed = false, uploads = 0;
  f.fs.rename = async (from, to) => {
    if (!delayed && JSON.parse(f.files.get(from)).images[0].uploading) {
      delayed = true;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await rename(from, to);
  };
  const client = new CricutCloudClient({ getAuth: () => auth, timeoutMs: 1, fetch: async (url, init) => {
    init.signal.throwIfAborted();
    const path = new URL(url).pathname;
    if (path === '/imagegenerator/v3/uploads/images') {
      uploads++;
      return Response.json({ image_id: -1, image_uuid: 'image-1' });
    }
    assert(path.startsWith('/canvas/v5/images/'), path);
    return new Response(null, { status: 503 });
  } });
  await assert.rejects(prepareStickers(client, f.fs, file), /HTTP 503/);
  assert(delayed);
  assert.equal(uploads, 1, 'a slow local journal must not expire an unsent request');
  assert.equal(f.read().images[0].imageId, -1);
  assert(!f.read().images[0].uploading);
});

test('an upload waiting on its marker does not send after a sibling rejection', { timeout: 5000 }, async t => {
  const f = fixture([1, 1]), rename = f.fs.rename;
  const secondMarker = Promise.withResolvers(), releaseSecond = Promise.withResolvers();
  const firstRejected = Promise.withResolvers(), uploads = [];
  let held = false;
  t.after(() => { secondMarker.resolve(); releaseSecond.resolve(); firstRejected.resolve(); });
  f.fs.rename = async (from, to) => {
    if (!held && JSON.parse(f.files.get(from)).images[1].uploading) {
      held = true; secondMarker.resolve(); await releaseSecond.promise;
    }
    await rename(from, to);
  };
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (path !== '/imagegenerator/v3/uploads/images') {
      assert(path.startsWith('/canvas/v5/images/'), path);
      return new Response(null, { status: 503 });
    }
    const name = init.body.get('image').name;
    uploads.push(name);
    if (name === 'Sticker 0') {
      await secondMarker.promise;
      firstRejected.resolve();
      return new Response(null, { status: 429 });
    }
    return Response.json({ image_id: -2, image_uuid: 'image-2' });
  } });
  const operation = prepareStickers(client, f.fs, file).then(() => undefined, error => error);
  await firstRejected.promise;
  await new Promise(resolve => setImmediate(resolve)); // Observe rejection before releasing marker 2.
  releaseSecond.resolve();
  const error = await operation;
  assert.match(error?.message ?? '', /HTTP 429/);
  assert.deepEqual(uploads, ['Sticker 0']);
  assert(f.read().images.every(item => !item.uploading), 'unsent work must not leave unknown markers');
  assert(f.read().images.every(item => item.imageId === undefined));
});

test('known upload rejection stops queued work before cleanup persistence completes', { timeout: 5000 }, async t => {
  const f = fixture([1, 1, 1, 1, 1, 1]);
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers());
  const firstFour = Promise.withResolvers(), secondGet = Promise.withResolvers();
  const cleanupEntered = Promise.withResolvers(), releaseCleanup = Promise.withResolvers();
  t.after(() => { releaseCleanup.resolve(); for (const gate of gates) gate.resolve(); cleanupEntered.resolve(); });
  let uploads = 0, rejected = false, held = false, active = 0, finished = false;
  const client = new CricutCloudClient({ getAuth: () => auth, fetch: async url => {
    const path = new URL(url).pathname;
    if (path !== '/imagegenerator/v3/uploads/images') {
      assert(path.startsWith('/canvas/v5/images/'), path);
      if (path.includes('/-2/')) { secondGet.resolve(); await cleanupEntered.promise; }
      return new Response(encodeNative('ImageBody', {}), { headers: { 'content-type': IMAGE_MEDIA_TYPE } });
    }
    const index = ++uploads;
    active++;
    if (index === 4) firstFour.resolve();
    try {
      await gates[index].promise;
      if (index === 1) { rejected = true; return new Response(null, { status: 429 }); }
      return Response.json({ image_id: -index, image_uuid: `image-${index}` });
    } finally { active--; }
  } });
  const rename = f.fs.rename;
  f.fs.rename = async (from, to) => {
    const next = JSON.parse(f.files.get(from));
    if (!held && rejected && !next.images[0].uploading) {
      held = true; cleanupEntered.resolve(); await releaseCleanup.promise;
    }
    await rename(from, to);
  };
  const operation = prepareStickers(client, f.fs, file).then(
    () => { finished = true; return undefined; },
    error => { finished = true; return error; }
  );
  await firstFour.promise;
  gates[2].resolve();
  await secondGet.promise; // Receipt 2 is already durable before rejection 1.
  gates[1].resolve();
  await cleanupEntered.promise;
  await new Promise(resolve => setImmediate(resolve)); // Let worker 2 finish its GET.
  assert.equal(finished, false);
  assert.equal(active, 2);
  releaseCleanup.resolve();
  for (const gate of gates) gate.resolve();
  const error = await operation;
  assert.match(error?.message ?? '', /HTTP 429/);
  assert.equal(active, 0, 'all active uploads drain before returning');
  assert.equal(uploads, 4, 'no queued image starts after the known rejection');
  const manifest = f.read();
  assert.equal(manifest.images.filter(item => item.imageId).length, 3);
  assert(manifest.images.every(item => !item.uploading));
});

for (const [name, respond] of [
  ['lost response', () => { throw Error('lost response'); }],
  ['HTTP 503', () => new Response(null, { status: 503 })],
  ['malformed success JSON', () => new Response('{', { status: 200 })],
  ['invalid upload receipt', () => Response.json({ image_id: 1, image_uuid: 'invalid' })]
]) {
  test(`${name} preserves the unknown outcome and blocks another POST`, async () => {
    const f = fixture();
    let uploads = 0;
    const client = new CricutCloudClient({ getAuth: () => auth, fetch: async url => {
      assert.equal(new URL(url).pathname, '/imagegenerator/v3/uploads/images');
      uploads++; return respond();
    } });
    await assert.rejects(prepareStickers(client, f.fs, file));
    assert.equal(f.read().images[0].uploading, true);
    await assert.rejects(prepareStickers(client, f.fs, file), /upload outcome is unknown/);
    assert.equal(uploads, 1);
  });
}

test('failed receipt persistence preserves the durable marker and blocks another POST', async () => {
  const f = fixture(), api = cloud(), rename = f.fs.rename;
  let failed = false;
  f.fs.rename = async (from, to) => {
    if (!failed && JSON.parse(f.files.get(from)).images[0].imageId) {
      failed = true; throw Object.assign(Error('ENOSPC receipt'), { code: 'ENOSPC' });
    }
    await rename(from, to);
  };
  await assert.rejects(prepareStickers(api.client, f.fs, file), /ENOSPC receipt/);
  assert.equal(f.read().images[0].uploading, true);
  assert.equal(f.read().images[0].imageId, undefined);
  await assert.rejects(prepareStickers(api.client, f.fs, file), /upload outcome is unknown/);
  assert.deepEqual(api.uploads, ['Sticker 0']);
});

for (const [name, quantities, options] of [
  ['per-item', [0x100000000], {}],
  ['aggregate', [0x80000000, 0x80000000], {}],
  ['quantity option', [1], { quantity: 0x100000000 }]
]) {
  test(`${name} quantity beyond the JS array limit fails before HTTP`, async () => {
    const f = fixture(quantities);
    let requests = 0;
    const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => {
      requests++; throw Error('HTTP must not start');
    } });
    await assert.rejects(prepareStickers(client, f.fs, file, undefined, options));
    assert.equal(requests, 0);
    assert(f.read().images.every(item => !item.uploading));
  });
}

for (const quantities of [[0xffffffff], [0x7fffffff, 0x80000000]]) {
  test(`representable quantity total ${quantities.join('+')} has no arbitrary quota`, async () => {
    const f = fixture(quantities);
    let requests = 0;
    const client = new CricutCloudClient({ getAuth: () => auth, fetch: async () => {
      requests++; throw Error('stop before any quantity-sized allocation');
    } });
    await assert.rejects(prepareStickers(client, f.fs, file), /before a response/);
    assert(requests > 0, 'the representable total must pass quantity preflight');
  });
}
