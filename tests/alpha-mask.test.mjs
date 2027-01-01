import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {Resvg} from '@resvg/resvg-js';
import {createAlphaSampler} from './helpers/alpha-sampler.mjs';
const sampleAlpha = createAlphaSampler();

function check(pixels,nativeWidth,nativeHeight,label){
 const resolution=Math.min(1,1600/Math.max(nativeWidth,nativeHeight));
 const width=Math.ceil(nativeWidth*resolution),height=Math.ceil(nativeHeight*resolution);
 const result=sampleAlpha(pixels,nativeWidth,nativeHeight,width,height);
 if(result===undefined)return false;
 const raw=Buffer.alloc(8+pixels.data.length);
 raw.writeUInt32BE(pixels.width,0);raw.writeUInt32BE(pixels.height,4);
 for(let i=0;i<pixels.width*pixels.height;i++)raw[11+i*4]=pixels.data[3+i*4];
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${nativeWidth} ${nativeHeight}"><image width="${nativeWidth}" height="${nativeHeight}" preserveAspectRatio="none" href="data:image/raw;base64,${raw.toString('base64')}"/></svg>`;
 const rgba=new Resvg(svg,{font:{loadSystemFonts:false}}).render().pixels;
 for(let i=0;i<result.length;i++)assert.equal(result[i],Number(rgba[i*4+3]>=1),`${label} at ${i%width},${Math.floor(i/width)}`);
 return true;
}

test('low alpha, .01 dimensions, and both sides of subpixel boundaries match Resvg',()=>{
 const dimensions=[.01,.12499,.125,.12501,.24999,.25,.25001,.49999,.5,.50001,.74999,.75,.75001,.99999,1,1.00001,1.24999,1.25,1.25001,1.49999,1.5,1.50001,2,2.49999,2.5,2.50001,3,3.5,4.24999,4.25,4.25001,7.01];
 const levels=[0,1,2,63,64,65,127,254,255];let cases=0;
 for(const nativeWidth of dimensions)for(const nativeHeight of dimensions)for(let pattern=0;pattern<11;pattern++){
  const pixels={width:3,height:5,depth:8,data:Buffer.alloc(3*5*4)};
  for(let i=0;i<15;i++)pixels.data[i*4+3]=pattern<9?levels[pattern]:pattern===9?levels[i%9]:i===7?1:0;
  cases+=Number(check(pixels,nativeWidth,nativeHeight,`${nativeWidth}x${nativeHeight} pattern ${pattern}`));
 }
 assert.equal(cases,11264);
});

test('2000 seeded random images and scales match Resvg',()=>{
 let seed=1;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 for(let i=0;i<2000;i++){
  const width=3+Math.floor(random()*80),height=3+Math.floor(random()*80);
  const nativeWidth=width*(.2+random()*2),nativeHeight=height*(.2+random()*2);
  const data=Buffer.alloc(width*height*4);
  for(let j=0;j<width*height;j++)data[j*4+3]=random()<.85?0:Math.floor(random()*256);
  assert.ok(check({width,height,data,depth:8},nativeWidth,nativeHeight,`random ${i}`));
 }
});

test('sampled rows retain exact alpha across clamping, row replacement and large scale changes',()=>{
 let checked=0;
 for(const width of [1,3,4,5,17])for(const height of [1,2,3,4,5,31,257]){
  const data=Buffer.alloc(width*height*4),levels=[0,1,63,64,65,255];
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   data[(y*width+x)*4+3]=y%7===0?0:y%7===1?255:levels[(x+y)%levels.length];
  }
  for(const [sx,sy] of [[.07,.03],[.2,.25],[.99,1.01],[1.01,4.25],[7.5,.125]]){
   checked+=Number(check({width,height,data,depth:8},width*sx+.125,height*sy+.25,`${width}/${height}/${sx}/${sy}`));
  }
 }
 assert(checked>=150);
});

test('sampling a tall image does not allocate another full image table',()=>{
 const bytes=readFileSync(new URL('../dist/renderer.wasm',import.meta.url));
 const wasm=new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
 const input=wasm.alloc(512*1000*4),output=wasm.alloc(128*250);
 try{
  assert(input&&output);
  const before=wasm.memory.buffer.byteLength;
  assert.equal(wasm.alpha(input,512,1000,512,1000,128,250,output),1);
  assert(wasm.memory.buffer.byteLength-before<512*1024,'sampling scratch must remain below 512 KiB');
 }finally{
  if(input)wasm.free(input,512*1000*4);
  if(output)wasm.free(output,128*250);
 }
});

test('unsupported depth, malformed input, and nearest-neighbor transforms use fallback',()=>{
 const valid={width:3,height:5,depth:8,data:Buffer.alloc(60)};
 for(const invalid of [null,{...valid,depth:16},{...valid,depth:4},{...valid,data:[]},
  {...valid,data:Buffer.alloc(59)},{...valid,width:NaN},{...valid,width:3.5},{...valid,height:0}]){
  assert.equal(sampleAlpha(invalid,3.1,5.1,4,6),undefined);
 }
 for(const value of [NaN,Infinity,-Infinity,0,-1,Number.MIN_VALUE,Number.MAX_VALUE]){
  assert.equal(sampleAlpha(valid,value,5.1,4,6),undefined);
  assert.equal(sampleAlpha(valid,3.1,value,4,6),undefined);
 }
 for(const value of [NaN,Infinity,0,-1,1.5,1601]){
  assert.equal(sampleAlpha(valid,3.1,5.1,value,6),undefined);
  assert.equal(sampleAlpha(valid,3.1,5.1,4,value),undefined);
 }
 assert.equal(sampleAlpha(valid,3,5,3,5),undefined);
 // Different doubles can become an identity transform after f32 rounding.
 assert.equal(sampleAlpha(valid,3+1e-8,5+1e-8,3,5),undefined);
});
