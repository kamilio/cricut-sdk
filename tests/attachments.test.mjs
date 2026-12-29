import assert from 'node:assert/strict';
import test from 'node:test';
import { downloadAttachment } from '../dist/attachments.js';

test('attachments accept ChatGPT signed URLs without forwarding credentials or following redirects', async () => {
  let calls = 0;
  const bytes = await downloadAttachment('https://files.oaiusercontent.com/art?signature=secret', undefined, async (url, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    assert.equal(options.signal, undefined);
    return new Response(Uint8Array.of(0, 255, 128));
  });
  assert.deepEqual(bytes, Uint8Array.of(0, 255, 128));
  for (const url of ['http://files.oaiusercontent.com/a', 'https://127.0.0.1/a', 'https://evil.com/a', 'https://files.oaiusercontent.com.evil.com/a', 'https://user:pass@files.oaiusercontent.com/a']) {
    await assert.rejects(downloadAttachment(url, undefined, () => { calls++; throw Error('unexpected'); }));
  }
  assert.equal(calls, 1);
  assert.deepEqual(await downloadAttachment('https://files.oaiusercontent.com/a', undefined, async () => new Response('x', { headers: { 'content-length': '999999999' } })), new TextEncoder().encode('x'));
});
