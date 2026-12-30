import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { SQLiteHostedOAuthStorage } from 'toolcraft/http/sqlite';
import { createCricutInteraction, OWNER_RECORD } from '../dist/linking.js';

const origin = 'https://mcp.example';
const token = (owner = 'owner') => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000)+3600, 'https://apis.cricut.com/claims/cricut-user-guid':owner })).toString('base64url')}.fixture`;
async function fixture(run) {
  const key=randomBytes(32), storage=new SQLiteHostedOAuthStorage({filename:':memory:',key});
  const before=globalThis.fetch;
  const previousLog=console.info, logs=[];
  console.info=line=>logs.push(JSON.parse(line));
  try {
    await storage.credentials.set(OWNER_RECORD,{accountId:'owner',auth:{accessToken:'original',refreshToken:'original-refresh'}});
    const transaction={id:'transaction-one',expiresAt:Date.now()+600000,redirectUri:'https://client.example/callback'};
    await storage.interactions.set(transaction);
    const interaction=createCricutInteraction(storage,key,origin+'/mcp');
    const response=await interaction.start({transaction,request:new Request(origin+'/authorize')});
    const html=await response.text();
    const csrf=html.match(/name="csrf" value="([^"]+)"/)[1];
    const login=new URL(html.match(/href="([^"]+)" target="_blank"/)[1].replaceAll('&amp;','&'));
    const callback=new URL('https://cricut.com/callback');
    callback.search=new URLSearchParams({code:'one-use-code',state:login.searchParams.get('state')}).toString();
    const cookie=response.headers.get('set-cookie').split(';')[0];
    const request=(patch={},headers={})=>new Request(origin+'/oauth/cricut',{method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded',cookie,...headers},body:new URLSearchParams({transaction:transaction.id,csrf,callback:callback.href,...patch})});
    const complete=async result=>{
      assert.deepEqual(result,{transactionId:transaction.id,accountId:'owner',credential:{accountId:'owner'}});
      await storage.interactions.delete(transaction.id);
      return new Response(null,{status:303,headers:{location:transaction.redirectUri}});
    };
    await run({storage,key,interaction,transaction,response,html,login,request,complete,callback,logs});
    const serialized=JSON.stringify(logs);
    for(const secret of [csrf,cookie,callback.href,'one-use-code','original-refresh','private-secret','foreign-secret','private-upstream-response','private-transport-error',transaction.id]) assert.equal(serialized.includes(secret),false);
    assert.ok(logs.every(log=>Object.keys(log).every(key=>['timestamp','event','attempt','status'].includes(key))));
  } finally {globalThis.fetch=before;console.info=previousLog;storage.close();}
}

test('Cricut linking exchanges a PKCE-bound code after restart and stores only owner credentials',()=>fixture(async f=>{
  assert.equal(f.response.headers.get('referrer-policy'),'same-origin');
  let exchanges=0;
  globalThis.fetch=async(url,init)=>{
    exchanges++;
    assert.equal(url,'https://auth.cricut.com/oauth/token');
    assert.equal(init.redirect,'error');
    const body=JSON.parse(init.body);
    assert.equal(body.grant_type,'authorization_code');
    assert.equal(body.redirect_uri,'https://cricut.com/callback');
    assert.equal(body.code,'one-use-code');
    assert.match(body.code_verifier,/^[A-Za-z0-9_-]{43}$/);
    assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'),f.login.searchParams.get('code_challenge'));
    assert.equal(f.html.includes(body.code_verifier),false);
    return Response.json({access_token:token(),refresh_token:'independent-refresh'});
  };
  const restarted=createCricutInteraction(f.storage,f.key,origin+'/mcp');
  const result=await restarted.handle({request:f.request(),complete:f.complete});
  assert.equal(result.status,303);
  assert.equal(exchanges,1);
  assert.equal(f.logs.find(log=>log.event==='oauth.completed').attempt,f.logs[0].attempt);
  const owner=await f.storage.credentials.get(OWNER_RECORD);
  assert.equal(owner.auth.refreshToken,'independent-refresh');
  assert.equal(owner.auth.userUuid,'owner');
  assert.equal((await restarted.handle({request:f.request(),complete:f.complete})).status,400);
  assert.equal(exchanges,1);
}));

test('Cricut linking rejects foreign origins, cookies, callbacks, state and expired attempts before exchange',()=>fixture(async f=>{
  globalThis.fetch=async()=>{throw Error('must not exchange')};
  const reject=async(request)=>{
    const result=await f.interaction.handle({request,complete:async()=>{throw Error('must not complete')}});
    assert.equal(result.status,400);
  };
  await reject(f.request({}, {origin:'https://attacker.example'}));
  await reject(f.request({}, {origin:'null'}));
  assert.equal(f.logs.at(-1).event,'oauth.origin_null');
  await reject(f.request({}, {cookie:'wrong=cookie'}));
  assert.equal(f.logs.at(-1).event,'oauth.csrf_rejected');
  await reject(f.request({csrf:'wrong'}));
  for(const url of [
    f.callback.href.replace('https://cricut.com/','https://attacker.example/'),
    f.callback.href.replace('https://','http://'),
    f.callback.href.replace('/callback?','/different?'),
    f.callback.href.replace('https://','https://user:password@'),
    f.callback.href+'&state=duplicate',f.callback.href+'&code=duplicate',f.callback.href+'#fragment',
    'https://cricut.com/callback?code=one-use-code&state=wrong'
  ])await reject(f.request({callback:url}));
  await f.storage.interactions.set({...f.transaction,expiresAt:Date.now()-1});
  await reject(f.request());
  assert.equal(f.logs.at(-1).event,'oauth.expired');
  assert.equal((await f.storage.credentials.get(OWNER_RECORD)).auth.accessToken,'original');
}));

test('Cricut linking preserves the owner when upstream fails or another account signs in',()=>fixture(async f=>{
  for(const fetcher of [
    async()=>Response.json({access_token:token('different-owner'),refresh_token:'foreign-secret'}),
    async()=>Response.json({access_token:token()}),
    async()=>Response.json({access_token:'invalid.private.token',refresh_token:'private-secret'}),
    async()=>new Response('private-upstream-response',{status:403}),
    async()=>{throw Error('private-transport-error')}
  ]){
    globalThis.fetch=fetcher;
    const result=await f.interaction.handle({request:f.request(),complete:async()=>{throw Error('must not complete')}});
    assert.equal(result.status,400);
    assert.doesNotMatch(await result.text(),/foreign-secret|private-secret|private-upstream-response|private-transport-error|different-owner/);
    assert.equal((await f.storage.credentials.get(OWNER_RECORD)).auth.accessToken,'original');
  }
  assert.equal(f.logs.find(log=>log.event==='oauth.exchange_http_error').status,403);
  assert.ok(f.logs.some(log=>log.event==='oauth.exchange_transport_error'));
  assert.ok(f.logs.some(log=>log.event==='oauth.exchange_invalid_tokens'));
  assert.ok(f.logs.some(log=>log.event==='oauth.owner_mismatch'));
}));

test('Cricut linking admits one exchange per simultaneous submission',()=>fixture(async f=>{
  let release,entered;
  const waiting=new Promise(resolve=>{release=resolve});
  const started=new Promise(resolve=>{entered=resolve});
  let calls=0;
  globalThis.fetch=async()=>{calls++;entered();await waiting;return Response.json({access_token:token(),refresh_token:'fresh'})};
  const first=f.interaction.handle({request:f.request(),complete:f.complete});
  await started;
  assert.equal((await f.interaction.handle({request:f.request(),complete:f.complete})).status,400);
  release();
  assert.equal((await first).status,303);
  assert.equal(calls,1);
}));
