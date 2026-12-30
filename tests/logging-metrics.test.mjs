import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { traceMcp, traceCommand } from '../dist/logging.js';
import { Workspace } from '../dist/workspace.js';
import { CricutCloudClient } from '../dist/client.js';

test('MCP metrics and shell stage timings preserve concurrent call identities and failures',async()=>{
  const directory=await mkdtemp('.cricut-test-metrics-'), previous=process.env.LOGS_DIRECTORY;
  process.env.LOGS_DIRECTORY=directory;
  const workspaces=[new Workspace(new CricutCloudClient()),new Workspace(new CricutCloudClient())];
  const failure=new Error('fixture failure');
  const handle=async(method,params)=>{
    if(method==='failure')return traceCommand({command:'fixture',args:[],cwd:'/'},async()=>{throw failure});
    return workspaces[params.workspace].exec(params.command);
  };
  const server={handleMessage:handle,createMessageSession:()=>({handleMessage:handle})};
  traceMcp(server);
  try{
    const session=server.createMessageSession(()=>{});
    const results=await Promise.all([
      server.handleMessage('tools/call',{workspace:0,command:'for i in 1 2 3; do cricut stickers requirements >/dev/null; done'},{requestId:'one'}),
      session.handleMessage('tools/call',{workspace:1,command:'cricut stickers requirements >/dev/null; cricut unknown-command'},{requestId:'two'})
    ]);
    assert.equal(results[0].exitCode,0);assert.notEqual(results[1].exitCode,0);
    await assert.rejects(server.handleMessage('failure',{},{}),error=>error===failure);
    const events=(await readFile(`${directory}/trace.jsonl`,'utf8')).trim().split('\n').map(JSON.parse);
    const calls=events.filter(e=>e.event==='mcp.request');
    assert.equal(calls.length,3);assert.equal(new Set(calls.map(e=>e.callId)).size,3);
    for(const [index,call]of calls.entries()){
      assert.ok(call.processMemory.rss>0);assert.ok(call.processPeakRssKiB>0);
      const stages=events.filter(e=>e.event==='shell.command.start'&&e.callId===call.callId);
      assert.equal(stages.length,[3,2,1][index]);
      for(const stage of stages){
        const end=events.find(e=>e.commandId===stage.commandId&&e.event!=='shell.command.start');
        assert.equal(end.callId,call.callId);assert.ok(end.durationMs>=0);
        assert.ok(end.processMemory.arrayBuffers>=0);assert.ok(end.processCpuUsageMicros.user>=0);
        assert.ok(end.processPeakRssKiB>0);
      }
      const end=events.find(e=>e.callId===call.callId&&['mcp.response','mcp.error'].includes(e.event));
      assert.ok(end.processMemory.heapUsed>0);assert.ok(end.processCpuUsageMicros.system>=0);
    }
    assert.equal(events.filter(e=>e.event==='shell.command.error').length,1);
    assert.equal(events.filter(e=>e.event==='mcp.error').length,1);
    assert.equal(events.filter(e=>e.event==='shell.command.end'&&e.exitCode!==0).length,1);
    const before=events.length;
    await workspaces[0].exec('cricut stickers requirements >/dev/null');
    assert.equal((await readFile(`${directory}/trace.jsonl`,'utf8')).trim().split('\n').length,before,'Call context must not escape its request');
  }finally{
    await Promise.all(workspaces.map(w=>w.dispose()));
    if(previous===undefined)delete process.env.LOGS_DIRECTORY;else process.env.LOGS_DIRECTORY=previous;
    await rm(directory,{recursive:true,force:true});
  }
});
