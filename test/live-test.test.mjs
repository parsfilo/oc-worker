import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,symlinkSync,linkSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {snapshot,testPatch} from '../src/live-test.mjs';
import {liveEnvelope} from '../src/live-session.mjs';

const file='test/new.test.mjs';
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'live-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'test'));
  const old=join(root,'test/old.test.mjs');
  writeFileSync(old,'original\n');
  const before=snapshot(root);
  return {old,path:join(root,file),patch:()=>testPatch(root,before,file)};
}
test('only test mode binds a new test path',()=>{
  const key='a'.repeat(43);
  const prefix='oc-live-v1:test:'+key+':';
  assert.equal(liveEnvelope(prefix+file).path,file);
  for(const bad of ['',file+'\n','test/../'+file,'src/x.test.mjs','test/foo.js'])
    assert.throws(()=>liveEnvelope(prefix+bad));
  for(const mode of ['review','offline'])assert.throws(()=>liveEnvelope(prefix.replace('test:',mode+':')+file));
});
test('export exactly one new file and reject other edits',t=>{
  const {path,old,patch}=setup(t);
  assert.throws(patch);
  writeFileSync(path,'ok\n');
  assert.match(patch().patch,/\+ok\n$/);
  writeFileSync(old,'changed\n');
  assert.throws(patch);
  rmSync(old);
  assert.throws(patch);
});
test('reject aliases, malformed bytes and executable output',t=>{
  const {path,old,patch}=setup(t);
  for(const link of [symlinkSync,linkSync]){
    link(old,path);assert.throws(patch);rmSync(path);
  }
  for(const data of ['',Buffer.from([255,10]),'a\0\n','no newline','x'.repeat(18000)+'\n','a\n'.repeat(8000)]){
    writeFileSync(path,data);assert.throws(patch);
  }
  writeFileSync(path,'ok\n');chmodSync(path,0o755);assert.throws(patch);
});

import {sourcePatch,sourceText} from '../src/live-test.mjs';
test('source edits require an existing bound module, unchanged peers and original bytes',t=>{
  const root=mkdtempSync(join(tmpdir(),'source-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path='src/catalog.mjs',file=join(root,path),key='x'.repeat(43);
  const input='oc-live-v1:edit:'+key+':'+path;
  assert.equal(liveEnvelope(input).path,path);
  for(const bad of [input.replace('edit','test'),input.replace('edit','review'),input.replace(path,'test/a.test.mjs'),input.replace(path,'src/../a.mjs')])
    assert.throws(()=>liveEnvelope(bad));
  mkdirSync(join(root,'src'));
  assert.throws(()=>sourceText(root,path));
  writeFileSync(file,'first\nlast\n');
  const before=snapshot(root),original=sourceText(root,path),patch=()=>sourcePatch(root,before,path,original);
  assert.throws(patch);
  writeFileSync(file,'first\nmiddle\nlast\n');
  assert.match(patch().patch,/ first\n\+middle\n last\n$/);
  assert.throws(()=>sourcePatch(root,before,path,'wrong\n'));
  writeFileSync(join(root,'extra'),'extra');
  assert.throws(patch);
});

import {bundlePaths,bundlePatch} from '../src/live-test.mjs';
test('bundle binds all files and rejects partial, duplicate and extra output',t=>{
 const root=mkdtempSync(join(tmpdir(),'bundle-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const dir of ['src','test'])mkdirSync(join(root,dir));
 const names='src/a.mjs,test/a.test.mjs',paths=bundlePaths(names);
 assert.equal(liveEnvelope('oc-live-v1:bundle:'+'A'.repeat(43)+':'+names).path,names);
 for(const bad of ['src/a.mjs',names+',src/a.mjs',names+',../a',names+',.github/a',names+',src/*.mjs'])
   assert.throws(()=>bundlePaths(bad));
 const file=join(root,paths[0]);
 writeFileSync(file,'old\n');
 const before=snapshot(root),run=()=>bundlePatch(root,before,paths,['old\n',null]);
 writeFileSync(file,'new\n');assert.throws(run);
 writeFileSync(join(root,paths[1]),'test\n');
 assert.equal(run().patch.match(/^diff --git /gm).length,2);
 writeFileSync(join(root,'extra'),'bad');assert.throws(run);
});
