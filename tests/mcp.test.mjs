import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, rename, stat } from 'node:fs/promises';
import { SQLiteHostedOAuthStorage } from 'toolcraft/http/sqlite';
import { OWNER_RECORD } from '../dist/server.js';

async function startServer() {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { startServer } from './dist/server.js';
    let refreshes = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.href === 'https://files.oaiusercontent.com/art.svg?signature=fixture') {
        assert.equal(init.headers, undefined);
        assert.equal(init.redirect, 'error');
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>');
      }
      if (url.href === 'https://auth.cricut.com/oauth/token') {
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'error');
        const body = JSON.parse(init.body);
        assert.equal(body.client_id, 'RueSyWNI5K4vYT9xw7hcBVuKPj22BmvF');
        if (body.grant_type === 'authorization_code') {
          assert.equal(body.redirect_uri, 'https://cricut.com/callback');
          assert.equal(body.code, 'fixture-code.' + createHash('sha256').update(body.code_verifier).digest('base64url'));
          const claims = { exp: Math.floor(Date.now() / 1000) + 30, 'https://apis.cricut.com/claims/cricut-user-guid': 'owner' };
          return Response.json({ access_token: 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture', refresh_token: 'fixture-refresh' });
        }
        assert.deepEqual(body, { grant_type: 'refresh_token', client_id: 'RueSyWNI5K4vYT9xw7hcBVuKPj22BmvF', refresh_token: 'fixture-refresh' });
        assert.equal(++refreshes, 1);
        const claims = { exp: Math.floor(Date.now() / 1000) + 3600, 'https://apis.cricut.com/claims/cricut-user-guid': 'owner' };
        return Response.json({ access_token: 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture', refresh_token: 'fixture-rotated' });
      }
      if (url.href === 'https://apis.cricut.com/canvas/v5/canvases') {
        assert.match(init.headers.get('Authorization'), /^Bearer e30\\./);
        assert.equal(init.redirect, 'error');
        return Response.json({ canvases: [], refreshes });
      }
      throw new Error('Unexpected upstream request in local MCP fixture');
    };
    const server = await startServer();
    process.send({ url: server.handle.url });
    process.disconnect();
  `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  const [handle] = await once(child, 'message');
  let closing;
  return { handle, close: () => closing ??= (async () => {
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.equal(code, 0, `Shutdown failed (${signal}): ${stderr}`);
  })() };
}

test('private OAuth imports artwork, renews stored credentials and restores isolated sessions on restart', async () => {
  const directory = await mkdtemp('.cricut-test-mcp-');
  const key = randomBytes(32);
  const resource = 'http://127.0.0.1:43210/mcp';
  const previous = { ...process.env };
  Object.assign(process.env, { PUBLIC_URL: resource, PORT: '0', DATA_DIR: directory, LOGS_DIRECTORY: directory,
    OAUTH_STORAGE_KEY: key.toString('base64') });
  const storage = new SQLiteHostedOAuthStorage({ filename: `${directory}/oauth.sqlite`, key });
  await storage.credentials.set(OWNER_RECORD, { accountId: 'owner', auth: { accessToken: 'never-expose-this-token', userUuid: 'owner', expiresAt: 1, refreshToken: 'fixture-refresh', clientId: 'fixture-client' } });
  storage.close();
  let server;
  try {
    server = await startServer();
    let endpoint = new URL(server.handle.url);
    endpoint.hostname = '127.0.0.1';
    let base = endpoint.origin;
    const rpc = async (token, method, params = {}) => fetch(endpoint, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {})
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    assert.equal((await rpc(null, 'tools/list')).status, 401);
    const registration = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' }) }).then(r => r.json());
    assert.equal(typeof registration.client_id, 'string');
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URL(`${base}/authorize`);
    authorize.search = new URLSearchParams({ response_type: 'code', client_id: registration.client_id, redirect_uri: 'https://client.example/callback', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource, state: 'fixture' }).toString();
    const login = await fetch(authorize);
    const html = await login.text();
    assert.equal(html.includes('Private connection key'), false);
    const cricutLogin = new URL(html.match(/href="([^"]+)" target="_blank"/)[1].replaceAll('&amp;', '&'));
    assert.equal(cricutLogin.origin, 'https://auth.cricut.com');
    assert.equal(cricutLogin.searchParams.get('code_challenge_method'), 'S256');
    const returnUrl = new URL('https://cricut.com/callback');
    returnUrl.search = new URLSearchParams({ code: `fixture-code.${cricutLogin.searchParams.get('code_challenge')}`, state: cricutLogin.searchParams.get('state') }).toString();
    const hidden = name => html.split(`name="${name}" value="`)[1].split('"')[0];
    const fields = { transaction: hidden('transaction'), csrf: hidden('csrf') };
    const submit = callback => fetch(`${base}/oauth/cricut`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(resource).origin, cookie: login.headers.get('set-cookie').split(';')[0] }, body: new URLSearchParams({ ...fields, callback }) });
    assert.equal((await submit('https://cricut.com/callback?code=wrong&state=wrong')).status, 400);
    const accepted = await submit(returnUrl.href);
    assert.equal(accepted.status, 303);
    assert.equal((await submit(returnUrl.href)).status, 400);
    const callback = new URL(accepted.headers.get('location'));
    const tokens = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code'), client_id: registration.client_id, redirect_uri: 'https://client.example/callback', code_verifier: verifier, resource }) }).then(r => r.json());
    assert.equal(typeof tokens.access_token, 'string');
    const initialize = () => rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' }, capabilities: {} }).then(r => r.json());
    const initialized = await initialize();
    assert.ok(initialized.result, JSON.stringify(initialized));
    assert.equal(initialized.result.serverInfo.version, '0.4.0');
    assert.match(initialized.result.instructions, /in memory/);
    const listed = await rpc(tokens.access_token, 'tools/list').then(r => r.json());
    assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['workspace__exec', 'workspace__import', 'workspace__read']);
    const importer = listed.result.tools.find(t => t.name === 'workspace__import');
    assert.deepEqual(importer._meta['openai/fileParams'], ['file']);
    assert.deepEqual(importer.inputSchema.properties.file.required, ['download_url', 'file_id']);
    let sessionId;
    const call = (name, args, selected = sessionId) => rpc(tokens.access_token, 'tools/call', { name: `workspace__${name}`, arguments: { ...args, ...(selected ? { session_id: selected } : {}) } }).then(r => r.json());
    const written = await call('exec', { command: "printf 'memory survives reconnect' > /note.txt" });
    assert.notEqual(written.result.isError, true, JSON.stringify(written));
    sessionId = JSON.parse(written.result.content[0].text).session_id;
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
    const second = await call('exec', { command: "printf 'separate workspace' > /note.txt" }, null);
    const secondId = JSON.parse(second.result.content[0].text).session_id;
    assert.notEqual(secondId, sessionId);
    assert.equal((await call('read', { path: '/note.txt' }, secondId)).result.content[0].text, 'separate workspace');
    assert.equal((await call('read', { path: '/note.txt' }, '../../oauth.sqlite')).result.isError, true);
    const cloudCalls = await Promise.all([sessionId, secondId].map(id => call('exec', { command: 'cricut canvases list --output json' }, id)));
    for (const response of cloudCalls) {
      assert.notEqual(response.result.isError, true, JSON.stringify(response));
      assert.deepEqual(JSON.parse(JSON.parse(response.result.content[0].text).stdout), { canvases: [], refreshes: 1 });
    }
    const attachment = { download_url: 'https://files.oaiusercontent.com/art.svg?signature=fixture', file_id: 'fixture-file', mime_type: 'image/svg+xml', file_name: 'art.svg' };
    const imported = await call('import', { file: attachment, path: '/art.svg' }, null);
    assert.notEqual(imported.result.isError, true, JSON.stringify(imported));
    const importedSession = JSON.parse(imported.result.content[0].text).session_id;
    assert.notEqual(importedSession, sessionId);
    const originalArt = (await call('read', { path: '/art.svg' }, importedSession)).result.content[0].text;
    assert.match(originalArt, /<svg/);
    assert.equal((await call('import', { file: attachment, path: '/art.svg' }, importedSession)).result.isError, true);
    assert.equal((await call('read', { path: '/art.svg' }, importedSession)).result.content[0].text, originalArt);
    assert.equal((await call('read', { path: '/art.svg' })).result.isError, true);
    assert.notEqual((await call('exec', { command: 'rsvg-convert /art.svg -o /imported.png' }, importedSession)).result.isError, true);
    const importedPreview = (await call('read', { path: '/imported.png' }, importedSession)).result.content[0];
    assert.equal(importedPreview.type, 'image');
    assert.deepEqual([...Buffer.from(importedPreview.data, 'base64').subarray(0, 8)], [137,80,78,71,13,10,26,10]);
    await initialize();
    assert.equal((await call('read', { path: '/note.txt' })).result.content[0].text, 'memory survives reconnect');
    assert.notEqual((await call('exec', { command: 'magick -size 16x16 xc:red /preview.png' })).result.isError, true);
    const preview = (await call('read', { path: '/preview.png' })).result.content[0];
    assert.equal(preview.type, 'image');
    assert.equal(preview.mimeType, 'image/png');
    assert.deepEqual([...Buffer.from(preview.data, 'base64').subarray(0, 8)], [137,80,78,71,13,10,26,10]);
    const env = await call('exec', { command: 'env' });
    assert.equal(JSON.stringify(env).includes('never-expose-this-token'), false);
    const large = await call('exec', { command: "printf '%600000s' x; printf '%600000s' x" });
    assert.notEqual(large.result?.isError, true, JSON.stringify(large.error));
    assert.equal(JSON.parse(large.result.content[0].text).stdout.length, 1200000);
    await server.close();
    const persisted = new SQLiteHostedOAuthStorage({ filename: `${directory}/oauth.sqlite`, key });
    try {
      const owner = await persisted.credentials.get(OWNER_RECORD);
      assert.equal(owner.accountId, 'owner');
      assert.equal(owner.auth.refreshToken, 'fixture-rotated');
      assert.ok(owner.auth.expiresAt > Date.now());
    } finally { persisted.close(); }
    server = await startServer();
    endpoint = new URL(server.handle.url);
    endpoint.hostname = '127.0.0.1';
    base = endpoint.origin;
    await initialize();
    const afterRestart = await call('read', { path: '/note.txt' });
    assert.ok(afterRestart.result, JSON.stringify(afterRestart));
    assert.equal(afterRestart.result.content[0].text, 'memory survives reconnect');
    assert.equal((await call('read', { path: '/note.txt' }, secondId)).result.content[0].text, 'separate workspace');
    assert.deepEqual((await call('read', { path: '/imported.png' }, importedSession)).result.content[0], importedPreview);
    const renewed = await call('exec', { command: 'cricut canvases list --output json' });
    assert.notEqual(renewed.result.isError, true, JSON.stringify(renewed));
    assert.deepEqual(JSON.parse(JSON.parse(renewed.result.content[0].text).stdout), { canvases: [], refreshes: 0 });
    const revoked = await fetch(`${base}/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refresh_token, client_id: registration.client_id }) });
    assert.equal(revoked.status, 200);
    assert.equal((await rpc(tokens.access_token, 'tools/list')).status, 401);
    const tracePath=`${directory}/trace.jsonl`;
    const beforeRotation=await readFile(tracePath,'utf8');
    assert.equal((await stat(tracePath)).mode & 0o777,0o600);
    for(const secret of ['never-expose-this-token','fixture-refresh','fixture-rotated',attachment.download_url,tokens.access_token,tokens.refresh_token]) assert.equal(beforeRotation.includes(secret),false);
    const logs=beforeRotation.trim().split('\n').map(line=>JSON.parse(line));
    const requests=logs.filter(log=>log.event==='mcp.request');
    const responses=logs.filter(log=>log.event==='mcp.response');
    assert.equal(requests.length,responses.length);
    assert.equal(new Set(requests.map(log=>log.callId)).size,requests.length);
    for(const request of requests) assert.equal(responses.filter(log=>log.callId===request.callId).length,1);
    assert.ok(requests.some(log=>log.method==='initialize'));
    assert.ok(requests.some(log=>log.method==='tools/list'));
    const largeRequest=requests.find(log=>log.params?.arguments?.command === "printf '%600000s' x; printf '%600000s' x");
    const largeResponse=responses.find(log=>log.callId===largeRequest.callId);
    assert.equal(JSON.parse(largeResponse.response.result.content[0].text).stdout.length,1200000);
    const importedRequest=requests.find(log=>log.params?.name==='workspace__import');
    assert.equal(importedRequest.params.arguments.file.download_url,'[redacted]');
    assert.ok(logs.some(log=>log.event==='http.auth.failure' && log.status===401));
    await rename(tracePath,`${tracePath}.1`);
    await rpc(null,'tools/list');
    const rotated=await readFile(tracePath,'utf8');
    assert.ok(JSON.parse(rotated.trim()).event==='http.auth.failure');
    assert.equal(await readFile(`${tracePath}.1`,'utf8'),beforeRotation);
  } finally {
    await server?.close();
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(directory, { recursive: true, force: true });
  }
});
