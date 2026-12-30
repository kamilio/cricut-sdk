import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import protobuf from 'protobufjs';
import { processCutPaths, nativeCompatibility } from '../dist/native.js';
import { CricutCloudClient } from '../dist/client.js';

const fixture=JSON.parse(await readFile(new URL('./fixtures/cut-paths.json',import.meta.url),'utf8'));
const paths=fixture.paths.map(p=>p.input);

// Independent framing of the raw-path variant returned for uploaded artwork.
function rawFrame(path,settings){
  const material=Buffer.from(settings.settings10,'base64'),key=randomBytes(64);
  const encrypt=(bytes,m)=>{const c=createCipheriv('aes-256-cbc',m.subarray(16,48),m.subarray(0,16)).setAutoPadding(false);const padded=Buffer.alloc(Math.ceil(bytes.length/16)*16);bytes.copy(padded);return Buffer.concat([c.update(padded),c.final()])};
  return Buffer.concat([Buffer.from([9,64]),randomBytes(23),encrypt(key,material),encrypt(Buffer.from(path),key)]).toString('base64');
}

test('portable codec decodes raw upload paths with independent wrapped keys',()=>{
  for(const path of paths)assert.equal(processCutPaths([rawFrame(path,fixture.settings)],fixture.settings,'parse')[0],path);
  assert.throws(()=>processCutPaths([rawFrame('<script/>',fixture.settings)],fixture.settings,'parse'),/Cannot decode/);
});

test('portable codec decodes independent native-helper references without changing contours',()=>{
  assert.deepEqual(processCutPaths(fixture.paths.map(p=>p.encoded),fixture.settings,'parse'),fixture.paths.map(p=>p.decoded));
  assert.deepEqual(processCutPaths(processCutPaths(paths,fixture.settings,'encrypt'),fixture.settings,'parse'),paths);
});

test('portable codec interoperates in both directions with the installed reference helper',t=>{
  const compatibility=nativeCompatibility();
  if(!compatibility.helperVersionVerified){t.skip('Reference Design Space 10.16.114 is not installed');return;}
  const protocol=protobuf.parse('syntax="proto3"; message Settings { string settings10=12; } message Paths { repeated string pathData=1; } message Message { Settings userSettings=3; string responseError=5; Paths encrypt=18; Paths encrypted=19; Paths parse=34; Paths parsed=35; }').root.lookupType('Message');
  const reference=(paths,operation,settings)=>{
    const bytes=protocol.encode(protocol.fromObject({userSettings:settings,[operation]:{pathData:paths}})).finish();
    const header=Buffer.alloc(4);header.writeUInt32LE(bytes.length);
    const result=execFileSync(compatibility.helperPath,[],{input:Buffer.concat([header,bytes]),timeout:10000,maxBuffer:16*1024*1024,stdio:['pipe','pipe','pipe']});
    assert.equal(result.readUInt32LE(0),result.length-4);
    const value=protocol.toObject(protocol.decode(result.subarray(4)));
    assert.ok(!value.responseError);
    const output=value[operation==='parse'?'parsed':'encrypted'].pathData;
    return operation==='parse'?output.map(p=>p.trimStart().startsWith('[')?JSON.parse(p).slice(1).join(' '):p):output;
  };
  for(let i=0;i<6;i++){
    const settings={settings10:randomBytes(48).toString('base64')};
    assert.deepEqual(processCutPaths(reference(paths,'encrypt',settings),settings,'parse'),paths);
    assert.deepEqual(reference(processCutPaths(paths,settings,'encrypt'),'parse',settings),paths);
    assert.deepEqual(reference(paths.map(path=>rawFrame(path,settings)),'parse',settings),paths);
  }
});

test('portable codec rejects wrong keys, malformed frames and invalid plaintext',()=>{
  const valid=fixture.paths[0].encoded;
  assert.throws(()=>processCutPaths([valid],{settings10:randomBytes(48).toString('base64')},'parse'),/Cannot decode/);
  for(const value of ['', 'not-base64', 'AA==', 'AAAA',valid.slice(0,-4),valid+'\n']) assert.throws(()=>processCutPaths([value],fixture.settings,'parse'));
  for(const offset of [0,1]){const frame=Buffer.from(valid,'base64');frame[offset]=0;assert.throws(()=>processCutPaths([frame.toString('base64')],fixture.settings,'parse'))}
  for(const size of [16,32,47,49,64]) assert.throws(()=>processCutPaths([valid],{settings10:Buffer.alloc(size).toString('base64')},'parse'),/key format/);
  const material=Buffer.from(fixture.settings.settings10,'base64');
  const badPayload=Buffer.from('["metadata",{}]');
  const padded=Buffer.alloc(16);badPayload.copy(padded);
  const cipher=createCipheriv('aes-256-cbc',material.subarray(16),material.subarray(0,16)).setAutoPadding(false);
  const frame=Buffer.from(valid,'base64'),end=frame[0]+16+frame[1];
  const malformed=Buffer.concat([frame.subarray(0,end),cipher.update(padded),cipher.final()]).toString('base64');
  assert.throws(()=>processCutPaths([malformed],fixture.settings,'parse'),/Malformed decoded/);
});

test('portable codec handles large paths without a fixed path quota',()=>{
  const path='M0 0'+ 'L1 1L2 2'.repeat(150000)+'Z';
  assert.deepEqual(processCutPaths(processCutPaths([path],fixture.settings,'encrypt'),fixture.settings,'parse'),[path]);
});

test('client uses the current account settings without invoking host helpers',async()=>{
  let account='first';
  const second={settings10:randomBytes(48).toString('base64')},seen=[];
  const client=new CricutCloudClient({allowNativeHelper:false,getAuth:()=>({accessToken:account}),fetch:async(url,init)=>{
    assert.equal(new URL(url).pathname,'/v4/Users/Settings');
    seen.push(init.headers.get('Authorization'));
    return Response.json(account==='first'?fixture.settings:second);
  }});
  const encoded=await client.cutPaths(paths,'encrypt');
  assert.deepEqual(await client.cutPaths(encoded,'parse'),paths);
  account='second';
  await assert.rejects(client.cutPaths(encoded,'parse'),/Cannot decode/);
  assert.deepEqual(await client.cutPaths(await client.cutPaths(paths,'encrypt'),'parse'),paths);
  assert.deepEqual(seen,['Bearer first','Bearer first','Bearer second','Bearer second','Bearer second']);
});
