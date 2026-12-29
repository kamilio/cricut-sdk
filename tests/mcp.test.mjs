import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { SQLiteHostedOAuthStorage } from 'toolcraft/http/sqlite';
import { OWNER_RECORD } from '../dist/server.js';

async function startServer() {
  const child = spawn(process.execPath, ['--input-type=module', '-e', "import { startServer } from './dist/server.js'; const server = await startServer(); process.send({ url: server.handle.url }); process.disconnect();"], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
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

test('private OAuth protects separate workspace sessions, restores both on restart and returns inline previews', async () => {
  const directory = await mkdtemp('.cricut-test-mcp-');
  const key = randomBytes(32);
  const connectionKey = randomBytes(32).toString('base64url');
  const resource = 'http://127.0.0.1:43210/mcp';
  const previous = { ...process.env };
  Object.assign(process.env, { PUBLIC_URL: resource, PORT: '0', DATA_DIR: directory,
    OAUTH_STORAGE_KEY: key.toString('base64'), CONNECTION_KEY_SHA256: createHash('sha256').update(connectionKey).digest('hex') });
  const storage = new SQLiteHostedOAuthStorage({ filename: `${directory}/oauth.sqlite`, key });
  await storage.credentials.set(OWNER_RECORD, { accountId: 'owner', auth: { accessToken: 'never-expose-this-token', userUuid: 'owner', expiresAt: Date.now() + 3600000 } });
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
    const hidden = name => html.split(`name="${name}" value="`)[1].split('"')[0];
    const fields = { transaction: hidden('transaction'), csrf: hidden('csrf') };
    const submit = key => fetch(`${base}/oauth/connect`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: login.headers.get('set-cookie').split(';')[0] }, body: new URLSearchParams({ ...fields, connectionKey: key }) });
    assert.equal((await submit('wrong')).status, 400);
    const accepted = await submit(connectionKey);
    assert.equal(accepted.status, 303);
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
    server = await startServer();
    endpoint = new URL(server.handle.url);
    endpoint.hostname = '127.0.0.1';
    base = endpoint.origin;
    await initialize();
    const afterRestart = await call('read', { path: '/note.txt' });
    assert.ok(afterRestart.result, JSON.stringify(afterRestart));
    assert.equal(afterRestart.result.content[0].text, 'memory survives reconnect');
    assert.equal((await call('read', { path: '/note.txt' }, secondId)).result.content[0].text, 'separate workspace');
    const revoked = await fetch(`${base}/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refresh_token, client_id: registration.client_id }) });
    assert.equal(revoked.status, 200);
    assert.equal((await rpc(tokens.access_token, 'tools/list')).status, 401);
  } finally {
    await server?.close();
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    await rm(directory, { recursive: true, force: true });
  }
});
