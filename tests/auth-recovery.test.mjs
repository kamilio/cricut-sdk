import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {ClassicLevel} from 'classic-level';
import {tokenAuth,refreshAuth,resolveAuth,saveSession,login} from '../dist/index.js';
const token=(user='owner',exp=Math.floor(Date.now()/1000)+3600)=>'audit.'+Buffer.from(JSON.stringify({exp,'https://apis.cricut.com/claims/cricut-user-guid':user})).toString('base64url')+'.signature';

test('refresh preserves identity, rotates credentials and rejects expired or foreign responses without leaking them',async()=>{
 const session={...tokenAuth(token()),refreshToken:'test-refresh',clientId:'test-client'};
 const fresh=await refreshAuth(session,async(url,init)=>{
  assert.equal(url,'https://auth.cricut.com/oauth/token');assert.equal(init.redirect,'error');
  assert.deepEqual(JSON.parse(init.body),{grant_type:'refresh_token',client_id:'test-client',refresh_token:'test-refresh'});
  return Response.json({access_token:token(),refresh_token:'rotated'});
 });assert.equal(fresh.refreshToken,'rotated');assert.equal(fresh.userUuid,'owner');
 for(const response of [{access_token:token('foreign')},{access_token:token('owner',1)},{access_token:'bad.token.secret'}])
  await assert.rejects(refreshAuth(session,async()=>Response.json(response)),e=>/refresh failed/.test(e.message)&&!e.message.includes('secret'));
 await assert.rejects(refreshAuth(session,async()=>{throw new Error('test-refresh')}),e=>!e.message.includes('test-refresh'));
});

test('expired saved sessions recover only the same account and concurrent refreshes share one exchange',async()=>{
 const cwd=process.cwd(),dir=await mkdtemp(join(cwd,'.cricut-test-auth-'));const before={token:process.env.CRICUT_ACCESS_TOKEN,data:process.env.CRICUT_USER_DATA,fetch:globalThis.fetch};
 try{
  process.chdir(dir);delete process.env.CRICUT_ACCESS_TOKEN;
  const userData=join(dir,'desktop');process.env.CRICUT_USER_DATA=userData;
  await mkdir(join(userData,'Local Storage','leveldb'),{recursive:true});
  const db=new ClassicLevel(join(userData,'Local Storage','leveldb'),{keyEncoding:'buffer',valueEncoding:'buffer'});
  for(const [client,user,exp]of[['client1','owner',3600],['client2','foreign',7200]])
   await db.put(Buffer.from(`@@auth0spajs@@::${client}::https://apis.cricut.com/public::`),Buffer.concat([Buffer.from([1]),Buffer.from(JSON.stringify({body:{access_token:token(user,Math.floor(Date.now()/1000)+exp)}}))]));
  await db.close();
  await saveSession(tokenAuth(token('owner',1)));
  assert.equal((await resolveAuth()).userUuid,'owner');
  assert.equal(tokenAuth(JSON.parse(await readFile('.cricut-session.json')).accessToken).userUuid,'owner');
  await saveSession({...tokenAuth(token('owner',1)),refreshToken:'rotate-once',clientId:'client1'});
  let calls=0;globalThis.fetch=async()=>{calls++;await new Promise(r=>setTimeout(r,20));return Response.json({access_token:token(),refresh_token:'new-refresh'})};
  const recovered=await Promise.all(Array.from({length:12},()=>resolveAuth()));
  assert.equal(calls,1);assert(recovered.every(x=>x.refreshToken==='new-refresh'));
  assert.equal(JSON.parse(await readFile('.cricut-session.json')).refreshToken,'new-refresh');
  await saveSession(tokenAuth(token('absent-owner',1)));
  await assert.rejects(resolveAuth(),/expired|different/);
  await writeFile('private.json',JSON.stringify({...tokenAuth(token()),refreshToken:'imported',clientId:'client1'}),{mode:0o600});
  assert.equal((await login('private.json')).refreshToken,'imported');
  process.env.CRICUT_ACCESS_TOKEN=token('environment');assert.equal((await login()).userUuid,'environment');
 }finally{process.chdir(cwd);globalThis.fetch=before.fetch;if(before.token===undefined)delete process.env.CRICUT_ACCESS_TOKEN;else process.env.CRICUT_ACCESS_TOKEN=before.token;if(before.data===undefined)delete process.env.CRICUT_USER_DATA;else process.env.CRICUT_USER_DATA=before.data;await rm(dir,{recursive:true,force:true})}
});
