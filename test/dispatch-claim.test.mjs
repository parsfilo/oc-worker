import test from 'node:test';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,symlinkSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {claimIndependentDispatch,readIndependentDispatchClaim} from '../src/dispatch-claim.mjs';

const key='validate-'+'a'.repeat(32),plan='b'.repeat(64),sha='c'.repeat(40);
function fixture(t){
 const temp=mkdtempSync(join(tmpdir(),'oc-claim-'));
 t.after(()=>rmSync(temp,{recursive:true,force:true}));
 return {temp,root:join(temp,'claims')};
}
test('creates a durable private reservation and rejects a repeated same-key attempt',t=>{
 const {root}=fixture(t),request={root,key,planSha256:plan,workflowSha:sha};
 assert.deepEqual(claimIndependentDispatch(request),{
  claimed:true,key,planSha256:plan,publishable:false
 });
 assert.deepEqual(readIndependentDispatchClaim(root,key),{
  version:1,state:'submission_may_have_occurred',key,planSha256:plan,
  workflowSha:sha,publishable:false
 });
 assert.throws(()=>claimIndependentDispatch(request));
 assert.throws(()=>claimIndependentDispatch({...request,planSha256:'d'.repeat(64)}));
 if(process.platform!=='win32')assert.equal(statSync(root).mode&0o077,0);
});
test('independent keys can be reserved without touching or overwriting existing claims',t=>{
 const {root}=fixture(t),req={root,key,planSha256:plan,workflowSha:sha};
 claimIndependentDispatch(req);
 const original=readFileSync(join(root,key+'.json'),'utf8');
 const key2='validate-'+'e'.repeat(32);
 claimIndependentDispatch({...req,key:key2});
 assert.equal(readFileSync(join(root,key+'.json'),'utf8'),original);
 assert.equal(readIndependentDispatchClaim(root,key2).key,key2);
});
test('rejects malformed key, hash, relative roots and invalid claim records',t=>{
 const {root}=fixture(t),req={root,key,planSha256:plan,workflowSha:sha};
 for(const bad of [
  {key:'../danger'},{key:'validate-test'},
  {planSha256:'bad'},{workflowSha:'bad'},{root:'relative/claims'},
  {root:root+'/../bad'}
 ])assert.throws(()=>claimIndependentDispatch({...req,...bad}));
 claimIndependentDispatch(req);
 assert.throws(()=>readIndependentDispatchClaim(root,'../other'));
});
test('does not follow an attacker-supplied symlink claim directory',t=>{
 const {temp,root}=fixture(t);
 // Windows may prohibit symlink creation for non-admin processes.
 try{symlinkSync(temp,root,'dir');}
 catch(e){if(process.platform==='win32')return;throw e;}
 assert.throws(()=>claimIndependentDispatch({root,key,planSha256:plan,workflowSha:sha}));
});

test('two independent Node processes attempting the same key admit exactly one',async t=>{
 const {root}=fixture(t);
 const moduleUrl=new URL('../src/dispatch-claim.mjs',import.meta.url).href;
 const request={root,key,planSha256:plan,workflowSha:sha};
 const source='import('+JSON.stringify(moduleUrl)+').then(m=>{'+
  'm.claimIndependentDispatch('+JSON.stringify(request)+');'+
  '}).catch(()=>process.exit(23));';
 const launch=()=>new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,['--input-type=module','-e',source],{
   windowsHide:true,stdio:['ignore','ignore','pipe']
  });
  p.on('error',reject);
  p.on('exit',code=>resolve(code));
 });
 const codes=await Promise.all([launch(),launch()]);
 assert.deepEqual(codes.sort((a,b)=>a-b),[0,23]);
 assert.equal(readIndependentDispatchClaim(root,key).key,key);
});
test('controller guards its actual workflow submission with a durable claim',()=>{
 const script=readFileSync(new URL('../scripts/dispatch-independent-target.mjs',import.meta.url),'utf8');
 const persist=script.indexOf('persistPlan(outputDirectory,plan)');
 const claim=script.indexOf('claimIndependentDispatch({key:request.expectedKey');
 const workflow=script.indexOf("gh(['workflow','run',request.workflow");
 assert.ok(persist>=0&&claim>persist&&workflow>claim);
 assert.match(script,/if\(mode==='dry-run'\)return result;/);
});
