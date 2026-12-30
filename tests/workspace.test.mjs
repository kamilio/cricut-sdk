import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Workspace } from '../dist/workspace.js';
import { CricutCloudClient } from '../dist/client.js';
import { encodeNative, encodeCanvas, decodeCanvas, graphicGroup, processCutPaths } from '../dist/native.js';
import { CANVAS_MEDIA_TYPE, IMAGE_MEDIA_TYPE } from '../dist/client.js';
import { createStickerPixSheets } from '../dist/stickerpix.js';
import { PNG } from 'pngjs';
import { Resvg } from '@resvg/resvg-js';

test('workspace retains files, cwd and variables while isolating other workspaces', async () => {
  const a = new Workspace(new CricutCloudClient());
  const b = new Workspace(new CricutCloudClient());
  try {
    assert.equal((await a.exec('mkdir art; cd art; export TITLE=hello; echo "$TITLE" > note.txt')).exitCode, 0);
    assert.equal((await a.exec('pwd; cat note.txt; echo "$TITLE"')).stdout, '/art\nhello\nhello\n');
    assert.equal((await b.exec('test -e /art/note.txt')).exitCode, 1);
    const json = await a.exec('printf \'{"name":"cricut"}\' | jq -r .name');
    assert.equal(json.exitCode, 0, json.stderr);
    assert.equal(json.stdout, 'cricut\n');
    for (const command of ['cricut auth login', 'cricut native status', 'cat /etc/passwd']) {
      assert.notEqual((await a.exec(command)).exitCode, 0);
    }
    for(const command of ['cricut paths encrypt --help','cricut stickers preview --help','cricut stickers nest --help']) assert.equal((await a.exec(command)).exitCode,0);
    const schema = await a.exec('cricut api schema CanvasBody --output json');
    assert.equal(schema.exitCode, 0, schema.stderr);
    assert(JSON.parse(schema.stdout).schema.fields.CanvasName);
    await a.write('/original.bin', Uint8Array.of(0, 255, 128));
    assert.deepEqual(await a.read('/original.bin'), Uint8Array.of(0, 255, 128));
    await assert.rejects(a.write('/original.bin', new Uint8Array()), /exist/i);
  } finally { await Promise.all([a.dispose(), b.dispose()]); }
});

test('ImageMagick creates, resizes and identifies real PNG artwork entirely in memory', async () => {
  const workspace = new Workspace(new CricutCloudClient());
  try {
    const result = await workspace.exec('magick -size 120x80 xc:none -fill red -draw "circle 40,40 40,10" /art.png && magick /art.png -resize 50% /small.png && identify -format "%wx%h" /small.png');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '60x40');
    assert.deepEqual((await workspace.read('/small.png')).slice(0, 8), Uint8Array.of(137,80,78,71,13,10,26,10));
  } finally { await workspace.dispose(); }
});

test('workspace files and output have no default application quotas', async () => {
  const workspace = new Workspace(new CricutCloudClient());
  try {
    const written = await workspace.exec("printf '%1000001s' x > /large.txt && wc -c < /large.txt");
    assert.equal(written.exitCode, 0, written.stderr);
    assert.equal(written.stdout.trim(), '1000001');
    const output = await workspace.exec("printf '%1000001s' x");
    assert.equal(output.exitCode, 0, output.stderr);
    assert.equal(output.stdout.length, 1000001);
    await workspace.write('/large.bin', new Uint8Array(21 * 1024 * 1024));
    assert.equal((await workspace.read('/large.bin')).length, 21 * 1024 * 1024);
    assert.equal((await workspace.exec('echo recovered')).stdout, 'recovered\n');
  } finally { await workspace.dispose(); }
});

test('installed SVG tools accept artwork beyond their former input quota', async () => {
  const workspace = new Workspace(new CricutCloudClient());
  try {
    const source = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><!--' + 'x'.repeat(4 * 1024 * 1024) + '--><rect width="32" height="32" fill="red"/></svg>';
    await workspace.write('/large.svg', new TextEncoder().encode(source));
    const result = await workspace.exec('rsvg-convert /large.svg -o /direct.png && svgo /large.svg -o /clean.svg && rsvg-convert /clean.svg -o /clean.png && identify -format "%wx%h" /clean.png');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.endsWith('32x32'), true);
    assert.deepEqual((await workspace.read('/direct.png')).slice(0, 8), Uint8Array.of(137,80,78,71,13,10,26,10));
  } finally { await workspace.dispose(); }
});

test('SVG artwork can be iterated, encoded as video and extracted back into a preview', async () => {
  const workspace = new Workspace(new CricutCloudClient());
  try {
    await workspace.write('/art.svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="red"/></svg>'));
    const svg = await workspace.exec('svgo /art.svg -o /clean.svg && rsvg-convert /clean.svg -o /art.png && magick /art.png -resize 80x60 /small.png');
    assert.equal(svg.exitCode, 0, svg.stderr);
    const encoded = await workspace.exec('ffmpeg -v error -loop 1 -i /small.png -t 0.2 -r 5 -c:v libx264 -pix_fmt yuv420p /clip.mp4');
    assert.equal(encoded.exitCode, 0, encoded.stderr);
    const probe = await workspace.exec('ffprobe -v error -show_entries stream=width,height,codec_name -of json /clip.mp4');
    assert.equal(probe.exitCode, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout).streams.map(({ width, height, codec_name }) => ({ width, height, codec_name })), [{ width: 80, height: 60, codec_name: 'h264' }]);
    const extracted = await workspace.exec('ffmpeg -v error -i /clip.mp4 -frames:v 1 /frame.png && identify -format "%wx%h" /frame.png');
    assert.equal(extracted.exitCode, 0, extracted.stderr);
    assert.equal(extracted.stdout, '80x60');
    assert.deepEqual((await workspace.read('/frame.png')).slice(0, 8), Uint8Array.of(137,80,78,71,13,10,26,10));
  } finally { await workspace.dispose(); }
});

test('iterated artwork uploads and saves a verified Cricut project through workspace commands', async () => {
  const image = { ImageRootGraphic: graphicGroup('upload', [{
    GraphicId: 'layer', Transform: { A: 1, D: 1 }, Visible: true,
    LayerGraphic: { LayerOutputType: 3, LayerNativeSize: { Width: 300, Height: 300 }, LayerData: new Uint8Array([1]),
      LayerFill: { FillType: 2, FillBitmap: { PrintMetaData: { FillSize: { Width: 300, Height: 300 } } } } }
  }]) };
  let uploaded, saved, writes = 0;
  const client = new CricutCloudClient({ allowNativeHelper: false,
    getAuth: () => ({ accessToken: 'fixture-secret', userUuid: 'fixture-owner' }),
    fetch: async (url, init) => {
      assert.equal(init.headers.get('Authorization'), 'Bearer fixture-secret');
      const path = new URL(url).pathname;
      if (path === '/imagegenerator/v3/uploads/images') {
        uploaded = new Uint8Array(await init.body.get('image').arrayBuffer());
        return Response.json({ image_id: -1, image_uuid: 'uploaded' });
      }
      if (path === '/canvas/v5/images/-1/uploaded') return new Response(encodeNative('ImageBody', image), { headers: { 'Content-Type': IMAGE_MEDIA_TYPE } });
      if (path === '/canvas/v5/canvases' && init.method === 'POST') {
        saved = decodeCanvas(init.body); writes++;
        return Response.json({ canvasId: 'saved' });
      }
      if (path === '/canvas/v5/canvases/saved' && (init.method ?? 'GET') === 'GET') return new Response(encodeCanvas(saved), { headers: { 'Content-Type': CANVAS_MEDIA_TYPE } });
      throw new Error(`Unexpected cloud operation ${init.method} ${path}`);
    }
  });
  const workspace = new Workspace(client);
  try {
    const run = async command => {
      const result = await workspace.exec(command);
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout;
    };
    await run('magick -size 300x300 xc:none -fill red -draw "circle 150,150 150,30" /source.png && magick /source.png -flop /art.png');
    await run('cricut images upload /art.png --output json > /upload.json');
    assert.deepEqual(uploaded, await workspace.read('/art.png'));
    await run(`jq '{name:"Local workflow",images:[{name:"Circle",imageId:.image_id,imageUuid:.image_uuid,width:1,height:1}]}' /upload.json > /manifest.json`);
    await run('cricut stickers build /manifest.json /sheets --output json');
    await run('cricut stickers check /sheets/sheet-1.pb --output json');
    assert.equal(JSON.parse(await run('cricut canvases create /sheets/sheet-1.pb --output json')).canvasId, 'saved');
    assert.equal(JSON.parse(await run('cricut canvases verify saved /sheets/sheet-1.pb --output json')).ok, true);
    assert.equal(writes, 1);
    assert.equal(saved.CanvasName.startsWith('Local workflow'), true);
    assert.equal((await run('env')).includes('fixture-secret'), false);
  } finally { await workspace.dispose(); }
});

test('workspace releases completed reads and disposes command workers', async () => {
  const child = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Workspace } from './dist/workspace.js';
    import { CricutCloudClient } from './dist/client.js';
    const workspace = new Workspace(new CricutCloudClient());
    try {
      await workspace.write('/data', new Uint8Array(1024 * 1024));
      let bytes = await workspace.read('/data');
      const reference = new WeakRef(bytes);
      bytes = undefined;
      await new Promise(resolve => setImmediate(resolve));
      global.gc();
      assert.equal(reference.deref(), undefined, 'the command queue retained the last file read');
      for (let i = 0; i < 3; i++) {
        const result = await workspace.exec('printf 1 | jq .; printf artwork | grep art; magick -size 16x16 xc:red /art.png');
        assert.equal(result.exitCode, 0, result.stderr);
      }
      await assert.rejects(workspace.read('/missing'));
      assert.equal((await workspace.exec('echo recovered')).stdout, 'recovered\\n');
    } finally {
      process.send('disposing');
      process.disconnect();
      await workspace.dispose();
    }
    await assert.rejects(workspace.exec('echo closed'), /closed/);
    await assert.rejects(workspace.read('/data'), /closed/);
  `], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  const disposing = once(child, 'message');
  await Promise.race([
    disposing,
    exited.then(([code, signal]) => { throw new Error(`Child exited before disposal (${code}, ${signal}): ${stderr}`); }),
  ]);
  // Bound disposal and process exit, without timing module loading or commands.
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    const [code, signal] = await exited;
    assert.equal(code, 0, `Child failed to retire (${signal}): ${stderr}`);
  } finally { clearTimeout(timer); }
});

test('workspace pulls an existing project and previews its cut contours while preserving a printed background',async()=>{
  const settings={settings10:Buffer.from(Array.from({length:48},(_,i)=>i+1)).toString('base64')};
  const sourcePng=new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="#123456"/><circle cx="100" cy="150" r="50" fill="yellow"/></svg>').render().asPng();
  const encoded=processCutPaths(['M0 0L200 0L200 300L0 300Z'],settings,'encrypt')[0];
  const image={ImageRootGraphic:graphicGroup('background',[{GraphicId:'source',Transform:{A:1,D:1},Visible:true,LayerGraphic:{
    LayerOutputType:3,LayerData:Buffer.from(encoded,'base64'),LayerNativeSize:{Width:200,Height:300},
    LayerImageDetails:[{ImageSourceId:-1,ImageSourceUuid:'uploaded'}],
    LayerFill:{FillType:2,FillRule:2,FillBitmap:{ImageSourceUuid:'uploaded',PrintMetaData:{FileName:'print.png',FillSize:{Width:200,Height:300}}}}
  }}])};
  const original=createStickerPixSheets('Background cards',[{name:'Card',image,width:.8,height:1.2}],'owner')[0];
  let uploaded;
  const client=new CricutCloudClient({allowNativeHelper:false,getAuth:()=>({accessToken:'private',userUuid:'owner'}),fetch:async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==='/print.png'){assert.equal(init.headers,undefined);return new Response(sourcePng,{headers:{'content-type':'image/png'}})}
    if(path==='/canvas/v5/canvases')return Response.json({canvases:[{canvasId:'existing',name:original.CanvasName}]});
    if(path==='/canvas/v5/canvases/existing')return new Response(encodeCanvas(original),{headers:{'content-type':CANVAS_MEDIA_TYPE}});
    if(path==='/canvas/v5/images/-1/uploaded')return new Response(encodeNative('ImageBody',image),{headers:{'content-type':IMAGE_MEDIA_TYPE}});
    if(['/canvas/v5/images/-1/uploaded/layerfillUrl/print.png','/canvas/v5/images/-1/00000000-0000-0000-0000-000000000000/layerfillUrl/print.png'].includes(path))return Response.json({layerFillUrl:'https://assets.cricut.com/print.png'});
    if(path==='/v4/Users/Settings')return Response.json(settings);
    if(path==='/imagegenerator/v3/uploads/images'){uploaded=Buffer.from(await init.body.get('image').arrayBuffer());return Response.json({image_id:-1,image_uuid:'uploaded'})}
    throw Error('Unexpected request');
  }});
  const workspace=new Workspace(client);
  try {
    const run=async command=>{const result=await workspace.exec(command);assert.equal(result.exitCode,0,result.stderr);return result.stdout};
    assert.equal(JSON.parse(await run('cricut canvases list --output json')).canvases[0].canvasId,'existing');
    await run('mkdir /project; cricut canvases get existing --destination /project/original.pb');
    assert.deepEqual(Buffer.from(await workspace.read('/project/original.pb')),Buffer.from(encodeCanvas(original)));
    await run('cricut native decode /project/original.pb --destination /project/canvas.json');
    assert.equal(JSON.parse(new TextDecoder().decode(await workspace.read('/project/canvas.json'))).CanvasName,'Background cards');
    await run('cricut images fill /project/print.png --id=-1 --uuid uploaded --file-name print.png');
    assert.deepEqual(Buffer.from(await workspace.read('/project/print.png')),sourcePng);
    await run('cricut images fill /project/legacy.png --id=-1 --file-name print.png');
    assert.deepEqual(Buffer.from(await workspace.read('/project/legacy.png')),sourcePng);
    assert.notEqual((await workspace.exec('cricut images fill /project/print.png --id=-1 --uuid uploaded --file-name print.png')).exitCode,0);
    assert.deepEqual(Buffer.from(await workspace.read('/project/print.png')),sourcePng);
    const report=JSON.parse(await run('cricut stickers preview /project/original.pb /project/cuts.png --output json'));
    assert.equal(report.ok,true);
    const proof=PNG.sync.read(Buffer.from(await workspace.read('/project/cuts.png')));
    let background=0,cutGuide=0;
    for(let i=0;i<proof.data.length;i+=4){const [r,g,b]=proof.data.subarray(i,i+3);background+=Number(r===18&&g===52&&b===86);cutGuide+=Number(r===218&&g===0&&b===122)}
    assert.ok(background>1000);assert.ok(cutGuide>100);
    await workspace.write('/project/background.png',sourcePng);
    await run('cricut images upload /project/background.png --output json');
    assert.deepEqual(uploaded,sourcePng);
    assert.deepEqual(Buffer.from(await workspace.read('/project/original.pb')),Buffer.from(encodeCanvas(original)));
  } finally {await workspace.dispose()}
});

test('workspace browses 1000 cloud projects across pages and pulls originals without cloud writes',async()=>{
  const projects=Array.from({length:1000},(_,i)=>({canvasId:`project-${i}`,canvasLegacyId:i+1,name:`Project ${i}`}));
  const requests=[];
  const client=new CricutCloudClient({getAuth:()=>({accessToken:'fixture'}),fetch:async(url,init)=>{
    assert.equal(init.method,undefined,'Browsing must only issue GET requests');
    const parsed=new URL(url);requests.push(parsed.pathname+parsed.search);
    if(parsed.pathname==='/canvas/v5/canvases'){
      const cursor=parsed.searchParams.get('start');
      const start=cursor===null?0:Number(cursor.slice('cursor /+'.length));
      assert.ok(Number.isInteger(start));
      const end=Math.min(start+137,projects.length);
      return Response.json({canvases:projects.slice(start,end),nextStart:end===projects.length?null:`cursor /+${end}`});
    }
    const project=projects.find(p=>parsed.pathname===`/canvas/v5/canvases/${p.canvasId}`);
    assert.ok(project,'Requested an existing project');
    return new Response(encodeCanvas({CanvasName:project.name,CanvasRootGraphic:graphicGroup(project.name,[])}),{headers:{'content-type':CANVAS_MEDIA_TYPE}});
  }});
  const workspace=new Workspace(client);
  try{
    const seen=[];let cursor;
    do{
      const result=await workspace.exec(`cricut canvases list${cursor?` --start '${cursor}'`:''} --output json`);
      assert.equal(result.exitCode,0,result.stderr);
      const page=JSON.parse(result.stdout);seen.push(...page.canvases);cursor=page.nextStart;
    }while(cursor);
    assert.deepEqual(seen,projects);
    for(const index of [0,500,999]){
      const path=`/project-${index}.pb`;
      const result=await workspace.exec(`cricut canvases get project-${index} --destination ${path}`);
      assert.equal(result.exitCode,0,result.stderr);
      assert.equal(decodeCanvas(await workspace.read(path)).CanvasName,projects[index].name);
    }
    const unchanged=await workspace.read('/project-999.pb');
    assert.notEqual((await workspace.exec('cricut canvases get project-0 --destination /project-999.pb')).exitCode,0);
    assert.deepEqual(await workspace.read('/project-999.pb'),unchanged);
    assert.equal(requests.filter(p=>p.startsWith('/canvas/v5/canvases?')||p==='/canvas/v5/canvases').length,8);
  }finally{await workspace.dispose()}
});

test('sticker manifest errors explain the required shapes before cloud access',async()=>{
  const workspace=new Workspace(new CricutCloudClient({getAuth:()=>{throw Error('Unexpected cloud access')}}));
  try{
    await workspace.write('/empty.json',new TextEncoder().encode('{}'));
    const build=await workspace.exec('cricut stickers build /empty.json /sheets');
    assert.notEqual(build.exitCode,0);assert.match(build.stderr,/imageId.*imageUuid/);
    const layout=await workspace.exec('cricut stickers layout /empty.json');
    assert.notEqual(layout.exitCode,0);assert.match(layout.stderr,/JSON array/);
    await workspace.write('/wrong-keys.json',new TextEncoder().encode(JSON.stringify({name:'Sheet',images:[{name:'Sticker',id:-1,uuid:'x',width:1,height:1}]})));
    const keys=await workspace.exec('cricut stickers build /wrong-keys.json /sheets');
    assert.notEqual(keys.exitCode,0);assert.match(keys.stderr,/not id and uuid/);
    assert.notEqual((await workspace.exec('test -e /sheets')).exitCode,0);
    assert.match((await workspace.exec('cricut stickers build --help')).stdout,/imageId/);
  }finally{await workspace.dispose()}
});
