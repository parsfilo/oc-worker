import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from '../src/agent/opencode.mjs';

test('the event stream survives a memory clean-up before anybody reads it',async()=>{
  setFlagsFromString('--expose_gc');
  const gc=runInNewContext('gc');
  const server=createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"type":"server.connected"}\n\n');
    setTimeout(()=>res.end('data: {"type":"session.execution.succeeded"}\n\n'),900);
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  const c=connect('http://127.0.0.1:'+server.address().port+'/','x');
  try{
    await c.open();
    for(let i=0;i<8;i++){gc();await delay(40)}
    const seen=[];
    for await(const e of c.events())seen.push(e.type);
    assert.deepEqual(seen,['server.connected','session.execution.succeeded']);
  }finally{c.close();server.closeAllConnections();server.close()}
});

test('native diagnostic parser rejects retry/tool output and unstructured failure without claiming availability',async()=>{
  const {assessNativeCli}=await import('../src/agent/native-model-diagnostic.mjs');
  const model='opencode/a-free',version='2.7.0',encode=events=>events.map(JSON.stringify).join('\n');
  const step={type:'step_start'},text={type:'text',part:{text:'ready'}},finish={type:'step_finish',part:{reason:'stop',tokens:{input:8,output:1,reasoning:0,cache:{read:0}}}};
  assert.equal(assessNativeCli(model,version,{code:0,stdout:encode([step,text,finish])}).status,'ready');
  const refusal=assessNativeCli(model,version,{code:1,stdout:encode([step,{type:'error',error:{type:'provider.free-limit',status:429,retryAfterMs:10000,response:{body:'untrusted raw body'}}}])},500);
  assert.equal(refusal.status,'refused');assert.equal(refusal.retryAt,10500);assert.equal(refusal.retryAfterMs,10000);assert.equal(refusal.observedAt,500);assert.equal(refusal.httpStatus,429);assert.ok(!JSON.stringify(refusal).includes('untrusted raw body'));
  for(const events of [[step,{type:'retry'},text,finish],[step,{type:'tool_use'},finish],[step,text,finish,text],[step,{type:'text',part:{text:'wrong'}},finish],[{type:'error',error:{type:'unknown'}}]])assert.equal(assessNativeCli(model,version,{code:0,stdout:encode(events)}).status,'invalid');
  assert.equal(assessNativeCli(model,version,{code:1,stdout:'not JSON'}).status,'invalid');
  assert.equal(assessNativeCli(model,version,{code:null,stdout:encode([step,text]),interrupted:true}).status,'interrupted');
});

test('fixed native wrapper verifies version, exact command, no credentials or provider overrides, expiry and proxy fail closed',{skip:process.platform!=='linux'},async()=>{
  const {runNativeModelDiagnostic,nativeDiagnosticPlugin}=await import('../src/agent/native-model-diagnostic.mjs');
  const {mkdtempSync,readFileSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'native-diagnostic-wrapper-')),model='opencode/a-free';
  let calls=0;
  const version=JSON.parse(readFileSync(new URL('../.github/actions/agent/package.json',import.meta.url),'utf8')).dependencies['@opencode/cli'];
  const invoke=async(cmd,args,{env,cwd,timeoutMs})=>{
    calls++;assert.equal(cmd,'opencode');assert.equal(env.GITHUB_TOKEN,undefined);assert.equal(env.OPENCODE_API_KEY,undefined);assert.ok(cwd.startsWith(dir));assert.ok(timeoutMs<=60000);
    if(args[0]==='--version')return {code:0,stdout:'opencode v'+version};
    assert.deepEqual(args,['run','--standalone','--format','json','--title','Work','--agent','oc-native-diagnostic','--model',model,'Answer with the single word: ready']);
    const cfg=JSON.parse(env.OPENCODE_CONFIG_CONTENT);assert.equal(cfg.model,model);assert.equal(cfg.providers,undefined);assert.equal(cfg.warming,false);assert.deepEqual(cfg.compaction,{auto:false,background:false});
    assert.equal(readFileSync(join(cfg.plugins[0],'server.js'),'utf8'),nativeDiagnosticPlugin);
    return {code:1,stdout:[{type:'step_start'},{type:'error',error:{type:'provider.free-limit',status:429,retryAfterMs:60000}}].map(e=>JSON.stringify(e)).join('\n')};
  };
  try{
    const env={PATH:'/bin',GITHUB_TOKEN:'synthetic-secret',OPENCODE_API_KEY:'synthetic-secret'};
    const result=await runNativeModelDiagnostic(model,dir,env,undefined,{invoke});
    assert.equal(calls,2);assert.equal(result.status,'refused');assert.equal(result.versionVerified,true);
    assert.equal((await runNativeModelDiagnostic(model,dir,{...env,HTTPS_PROXY:'synthetic-proxy'},undefined,{invoke})).status,'invalid');
    assert.equal((await runNativeModelDiagnostic(model,dir,env,undefined,{invoke,now:()=>10,deadlineAt:9})).status,'invalid');assert.equal(calls,2);
    const bad=await runNativeModelDiagnostic(model,dir,env,undefined,{invoke:async()=>({code:0,stdout:'wrong version'})});
    assert.equal(bad.versionVerified,false);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
