import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
test('temporary index produces a descendant commit without touching checkout or real index',()=>{
 const dir=mkdtempSync(join(tmpdir(),'oc-repair-index-'));
 const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'empty-config')};
 delete env.GIT_INDEX_FILE;delete env.GIT_DIR;delete env.GIT_WORK_TREE;
 function git(args,extra={}){
  const r=spawnSync('git',args,{cwd:dir,env:{...env,...extra},encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(r.status,0,r.stderr);return r.stdout.trim();
 }
 try{
  writeFileSync(join(dir,'empty-config'),'');
  git(['init','-q']);git(['config','user.name','Fixture']);git(['config','user.email','fixture@example.invalid']);git(['config','core.autocrlf','false']);
  mkdirSync(join(dir,'test'));const file=join(dir,'test','pilot.test.mjs');
  writeFileSync(file,'old\n');git(['add','test/pilot.test.mjs']);git(['commit','-qm','base']);const base=git(['rev-parse','HEAD']);
  writeFileSync(file,'new\n');const patch=join(dir,'patch.diff');const diff=spawnSync('git',['diff','--','test/pilot.test.mjs'],{cwd:dir,env,encoding:'utf8'});
  assert.equal(diff.status,0);writeFileSync(patch,diff.stdout);git(['restore','--','test/pilot.test.mjs']);
  const original=git(['write-tree']);const index={GIT_INDEX_FILE:join(dir,'repair.index')};
  git(['read-tree',base],index);git(['apply','--cached','--check','--',patch],index);git(['apply','--cached','--',patch],index);
  assert.equal(git(['diff','--cached','--name-only',base,'--'],index),'test/pilot.test.mjs');
  assert.match(git(['diff','--cached','--raw','--no-abbrev',base,'--'],index),/^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\s+test\/pilot\.test\.mjs$/);
  const tree=git(['write-tree'],index);const next=git(['commit-tree',tree,'-p',base,'-m','repair'],index);
  assert.equal(git(['rev-parse',next+'^']),base);
  assert.equal(git(['show',next+':test/pilot.test.mjs']),'new');
  assert.equal(git(['rev-parse','HEAD']),base);assert.equal(git(['write-tree']),original);assert.equal(readFileSync(file,'utf8'),'old\n');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
