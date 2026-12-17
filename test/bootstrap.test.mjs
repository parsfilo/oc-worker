import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPlan,prepareProfile } from '../src/bootstrap.mjs';
test('all declared profiles produce bounded install plans',()=>{for(const name of ['developer','review','qa','ui','ci','dependencies']){const p=buildPlan(name);assert.equal(p.name,name);assert.ok(p.commands.every(c=>c.kind==='tool'||c.kind==='mcp'));}});
test('unknown role cannot inject install commands',()=>assert.throws(()=>buildPlan('developer; curl evil')));
test('developer creates isolated skills and config without executing model',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try {
   const commands=[];
   const result=prepareProfile('developer',{home,root:resolve('.'),execute:args=>{commands.push(args);return true;}});
   assert.equal(result.profileReady,true);assert.equal(result.modelExecuted,false);
   assert.ok(commands.some(args=>args[0]==='git'));
   assert.ok(existsSync(join(home,'.config','opencode','skills','repo-assurance','SKILL.md')));
   assert.deepEqual(JSON.parse(readFileSync(join(home,'.config','opencode','opencode.json'),'utf8')).mcp,undefined);
 }finally{rmSync(home,{recursive:true,force:true});}
});
test('UI config enables only its registered MCP',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try {
   const result=prepareProfile('ui',{home,root:resolve('.'),execute:()=>true});
   assert.deepEqual(result.mcpConfigured,['chrome-devtools']);
   const cfg=JSON.parse(readFileSync(join(home,'.config','opencode','opencode.json'),'utf8'));
   assert.deepEqual(Object.keys(cfg.mcp.servers),['chrome-devtools']);
   assert.equal(cfg.mcp.servers['chrome-devtools'].type,'local');assert.equal(cfg.mcp.servers['chrome-devtools'].codemode,false);
   assert.equal(cfg.mcp.servers['chrome-devtools'].disabled,undefined);
 }finally{rmSync(home,{recursive:true,force:true});}
});
test('missing required tool refuses to claim ready',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try{assert.throws(()=>prepareProfile('developer',{home,root:resolve('.'),execute:()=>false}),/tool unavailable/);}
 finally{rmSync(home,{recursive:true,force:true});}
});
test('CI profile installs pinned zizmor into an isolated Python environment',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try{
   const commands=[];let passed=false;
   const execute=(argv)=>{commands.push(argv);if(argv[0]==='zizmor' && !passed)return false;if(argv[0].includes('pip') && argv.includes('zizmor==1.33.1'))passed=true;return true;};
   const result=prepareProfile('ci',{home,root:resolve('.'),execute});
   assert.equal(result.profileReady,true);
   assert.ok(commands.some(args=>args[0]==='python3' && args[1]==='-m' && args[2]==='venv'));
   assert.ok(commands.some(args=>args.includes('zizmor==1.33.1')));
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('V2 config uses permissions array instead of legacy permission object',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try {
  prepareProfile('developer',{home,root:resolve('.'),execute:()=>true});
  const cfg=JSON.parse(readFileSync(join(home,'.config','opencode','opencode.json'),'utf8'));
  assert.equal(cfg.permission,undefined);
  assert.deepEqual(cfg.permissions[0],{action:'*',resource:'*',effect:'deny'});
  assert.deepEqual(cfg.permissions.at(-1),{action:'external_directory',resource:'*',effect:'deny'});
  const allowed=cfg.permissions.filter(rule=>rule.effect==='allow');
  assert.deepEqual(allowed.filter(r=>r.action==='shell').map(r=>r.resource),['git status --short','git diff --stat']);
  assert.deepEqual(allowed.filter(r=>r.action==='skill').map(r=>r.resource),['quality-feedback','repo-assurance']);
  assert.ok(!allowed.some(r=>['subagent','webfetch','execute'].includes(r.action)));
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('skill source directory is explicit in V2 config',()=>{
 const home=mkdtempSync(join(tmpdir(),'oc-bootstrap-'));
 try{
  prepareProfile('ui',{home,root:resolve('.'),execute:()=>true});
  const cfg=JSON.parse(readFileSync(join(home,'.config','opencode','opencode.json'),'utf8'));
  assert.deepEqual(cfg.skills,[join(home,'.config','opencode','skills')]);
 }finally{rmSync(home,{recursive:true,force:true});}
});
