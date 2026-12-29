import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshAuth, tokenAuth } from '../dist/index.js';

const token = (user = 'owner') => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://apis.cricut.com/claims/cricut-user-guid': user })).toString('base64url')}.signature`;
const session = { ...tokenAuth(token()), refreshToken: 'refresh-secret', clientId: 'public-client' };

test('refresh exchanges only with Cricut and retains the rotated session', async () => {
  const refreshed = await refreshAuth(session, async (url, init) => {
    assert.equal(url, 'https://auth.cricut.com/oauth/token');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(init.body), { grant_type: 'refresh_token', client_id: 'public-client', refresh_token: 'refresh-secret' });
    return Response.json({ access_token: token(), refresh_token: 'rotated-secret' });
  });
  assert.equal(refreshed.refreshToken, 'rotated-secret');
  assert.equal(refreshed.clientId, session.clientId);
  assert.equal(refreshed.userUuid, 'owner');
});

test('refresh retains a nonrotating token and rejects account changes', async () => {
  assert.equal((await refreshAuth(session, async () => Response.json({ access_token: token() }))).refreshToken, session.refreshToken);
  await assert.rejects(refreshAuth(session, async () => Response.json({ access_token: token('someone-else') })), /account/);
});

test('refresh errors do not disclose upstream bodies or credentials', async () => {
  for (const fetcher of [
    async () => new Response('private upstream body', { status: 403 }),
    async () => { throw new Error('refresh-secret'); },
    async () => Response.json({ access_token: 'malformed private token with spaces' }),
  ]) {
    await assert.rejects(refreshAuth(session, fetcher), error => /Cricut/.test(error.message) && !/private|secret/.test(error.message));
  }
  await assert.rejects(refreshAuth(tokenAuth(token()), async () => { throw new Error('must not fetch'); }), /refresh token, client ID and account identity/);
});
