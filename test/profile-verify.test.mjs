import {join,resolve} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyMcpOutput,verifySkillOutput,verifyProfile} from '../src/profile-verify.mjs';
import {developerRules as rulesFor} from '../src/bootstrap.mjs';
test('skills are verified by exact ID, not name substrings',()=>{
 assert.deepEqual(verifySkillOutput('[{"id":"repo-assurance","name":"Repository Assurance"}]', ['repo-assurance']),['repo-assurance']);
 assert.throws(()=>verifySkillOutput('[{"id":"repo-assurance-extra"}]',['repo-assurance']),/not discovered/);
});
test('MCP server requires connected result on same line',()=>{
 assert.deepEqual(verifyMcpOutput('✓ chrome-devtools connected',['chrome-devtools']),['chrome-devtools']);
 for(const s of ['✗ chrome-devtools failed','chrome-devtools pending','other-server connected\nchrome-devtools disconnected'])assert.throws(()=>verifyMcpOutput(s,['chrome-devtools']),/not connected/);
});
test('all profile skills must be genuinely discovered',()=>{
 const result=verifyProfile('review',{home:'fake-home',run:(_c,args)=>{
  if(args[0]==='api' && args.includes('skill.list'))return {status:0,stdout:'{"data":[{"id":"quality-feedback"},{"id":"pr-code-review"},{"id":"repository-audit"}]}'};
  if(args.includes('config.get'))return {status:0,stdout:JSON.stringify([{
   type:'document',path:join(resolve('target'),'.opencode','opencode.json'),
   info:{skills:['/tmp/skills'],instructions:['x','y','z'],mcp:{servers:{}}}
  }])};
  throw new Error('Unexpected CLI call');
 }});
 assert.equal(result.runtimeRegistrationVerified,true);
 assert.equal(result.modelExecuted,false);
});
test('ui profile requires both skills and MCP connected state',()=>{
 const run=(_c,args)=>args[0]==='api'?
 {status:0,stdout:'[{"id":"product-acceptance"},{"id":"web-design-guidelines"}]'}:
 {status:0,stdout:'✓ chrome-devtools connected'};
 assert.deepEqual(verifyProfile('ui',{home:'fake-home',run}).connectedMcp,['chrome-devtools']);
});
test('unavailable runtime skill API returns an explicit incomplete status',()=>{
 const result=verifyProfile('developer',{home:'fake',run:()=>({status:1,stdout:''})});
 assert.equal(result.runtimeRegistrationVerified,false);
 assert.equal(result.registrationStatus,'partial');
 assert.ok(result.warnings.includes('skill_api_unavailable'));
});

test('skill API requests the exact target directory',()=>{
 const argsSeen=[];
 verifyProfile('developer',{home:'fake',cwd:'/tmp/project',run:(_cmd,args)=>{
  argsSeen.push(args);
  return {status:0,stdout:'{"data":[{"id":"repo-assurance"}]}'};
 }});
 assert.ok(argsSeen[0].includes('location[directory]=/tmp/project'));
});

test('missing runtime skill registration is never reported as complete',()=>{
 const x=verifyProfile('developer',{home:'fake',run:()=>({status:0,stdout:'{"data":[]}'} )});
 assert.equal(x.runtimeRegistrationVerified,false);
 assert.ok(x.warnings.includes('skill_registry_unverified'));
 assert.equal(x.discoveredSkills.length,0);
});
test('MCP connection errors remain explicit while bootstrap stays observable',()=>{
 const x=verifyProfile('ui',{home:'fake',run:(_cmd,args)=>{
  if(args[0]==='mcp')return {status:0,stdout:'chrome-devtools disconnected'};
  return {status:0,stdout:'{"data":[{"id":"product-acceptance"},{"id":"web-design-guidelines"}]}'};
 }});
 assert.equal(x.registrationStatus,'partial');
 assert.deepEqual(x.connectedMcp,[]);
 assert.ok(x.warnings.includes('mcp_disconnected'));
});

test('effective configuration is summarized without printing provider secrets',()=>{
 const result=verifyProfile('ui',{home:'x',cwd:'/tmp/target',run:(_cmd,args)=>{
  if(args.includes('config.get'))return {status:0,stdout:JSON.stringify([{type:'document',
   path:join('/tmp/target','.opencode','opencode.json'),
   info:{mcp:{servers:{'chrome-devtools':{type:'local',api_key:'SECRET'}}},
    skills:['/tmp/target/.opencode/skills'],instructions:['a','b'],token:'SECRET'}}])};
  if(args[0]==='mcp')return {status:0,stdout:'chrome-devtools connected'};
  return {status:0,stdout:JSON.stringify({data:[{id:'product-acceptance'},{id:'web-design-guidelines'}]})};
 }});
 assert.equal(result.configEvidence.hasMcpConfig,true);
 assert.equal(result.configEvidence.instructionsConfigured,true);
 assert.doesNotMatch(JSON.stringify(result),/SECRET/);
});

test('MCP is checked against the isolated server instead of a shared service',()=>{
 const seen=[];
 verifyProfile('ui',{home:'fake',run:(_cmd,args)=>{
  seen.push(args);
  if(args[0]==='mcp')return {status:0,stdout:'chrome-devtools connected'};
  if(args.includes('skill.list'))return {status:0,stdout:'{"data":[{"id":"product-acceptance"},{"id":"web-design-guidelines"}]}'};
  return {status:0,stdout:'[]'};
 }});
 assert.ok(seen[0].includes('--standalone'));
});

test('skill evidence requires the actual ID, not a description or display name',()=>{
 for(const s of ['{"data":[{"id":"other","description":"repo-assurance"}]}',
   '{"data":[{"name":"repo-assurance"}]}','repo-assurance'])
   assert.throws(()=>verifySkillOutput(s,['repo-assurance']));
});
test('MCP not connected is not a successful connection',()=>{
 assert.throws(()=>verifyMcpOutput('chrome-devtools not connected',['chrome-devtools']),/not connected/);
});
test('cold registry polling reuses the same private server until actual readiness',()=>{
 const seen=[];let mcp=0,skills=0;
 const cwd=resolve('target');
 const result=verifyProfile('ui',{home:'fake',cwd,serverUrl:'http://127.0.0.1:45678',
  attempts:3,pause:()=>{},run:(_c,args)=>{
   seen.push(args);
   if(args[0]==='mcp')return {status:0,stdout:++mcp===1?'No MCP servers configured':'✓ chrome-devtools  connected'};
   if(args.includes('skill.list'))return {status:0,stdout:JSON.stringify({data:++skills===1?[]:[{id:'product-acceptance'},{id:'web-design-guidelines'}]})};
   return {status:0,stdout:JSON.stringify([{type:'document',path:join(cwd,'.opencode','opencode.json'),
    info:{skills:['x'],instructions:['a','b'],mcp:{servers:{'chrome-devtools':{}}}}}])};
  }});
 assert.equal(result.runtimeRegistrationVerified,true);
 assert.equal(mcp,2);assert.equal(skills,2);
 assert.ok(seen.every(args=>args.includes('--server')&&args.includes('http://127.0.0.1:45678')&&!args.includes('--standalone')));
});
test('cold registry polling is bounded and fails closed',()=>{
 let calls=0;
 const result=verifyProfile('developer',{home:'fake',attempts:3,pause:()=>{},
  run:(_c,args)=>{if(args.includes('skill.list'))calls++;return {status:0,stdout:'{"data":[]}'};}});
 assert.equal(calls,3);
 assert.equal(result.runtimeRegistrationVerified,false);
 assert.ok(result.warnings.includes('skill_registry_unverified'));
});

import {developerRules} from '../src/bootstrap.mjs';
import {requireDeveloperRules} from '../src/remote-run.mjs';
test('normal developer tasks require both registered policies and no unapproved grants',()=>{
 const home=resolve('test-home'),cwd=resolve('target');
 const info={permissions:developerRules(),skills:['skills'],instructions:['a','b']};
 const global={type:'document',path:join(home,'.config','opencode','opencode.json'),info};
 const project={type:'document',path:join(cwd,'.opencode','opencode.json'),info};
 const inspect=sources=>verifyProfile('developer',{home,cwd,env:{},run:(_c,args)=>({
   status:0,stdout:JSON.stringify(args.includes('config.get')?sources:[{id:'repo-assurance'},{id:'quality-feedback'}])
 })});
 const ok=inspect([global,project]);
 assert.equal(ok.rulesVerified,true);
 requireDeveloperRules(ok);
 const extra={type:'document',path:'extra',info:{permissions:[{action:'shell',resource:'*',effect:'allow'}]}};
 for(const sources of [[global],[project],[global,project,extra],[global,{...project,info:extra.info}]]){
   const bad=inspect(sources);
   assert.equal(bad.runtimeRegistrationVerified,false);
   assert.throws(()=>requireDeveloperRules(bad));
 }
 for(const change of [{policyVersion:2},{profile:'review'},{warnings:['unknown']},{connectedMcp:['other']}]){
   assert.throws(()=>requireDeveloperRules({...ok,...change}));
 }
});
test('workflow files are closed to the model unless the plan asked for them',()=>{
  const closed=rulesFor(),open=rulesFor(undefined,true);
  const denies=(rules,path)=>rules.some(r=>r.effect==='deny'&&r.resource===path&&['edit','read'].includes(r.action));
  assert.ok(denies(closed,'.github/workflows/*'));
  assert.ok(!denies(open,'.github/workflows/*'));
  for(const path of ['.git/*','.opencode/*','.env','opencode.json'])assert.ok(denies(open,path),path);
});
