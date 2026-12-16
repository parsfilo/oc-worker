import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareValidationPlan,readValidationContract} from '../src/target-validation.mjs';
import {rebuildValidationTree,materializeValidationTree,observeValidationSnapshot} from '../src/validation-snapshot.mjs';
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'oc-snapshot-fixture-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const repo=join(root,'repo');mkdirSync(repo);
 const git=(...args)=>{
  const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,r.stderr);return r.stdout.trimEnd();
 };
 git('init','-q');git('config','core.autocrlf','false');
 git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');git('config','commit.gpgsign','false');
 mkdirSync(join(repo,'src'));mkdirSync(join(repo,'tests'));
 const source='src/a.py',testPath='tests/test_a.py';
 writeFileSync(join(repo,source),'def add(a,b):\n    return 0\n');
 writeFileSync(join(repo,testPath),'import unittest\n');
 writeFileSync(join(repo,'.gitattributes'),'tests/* export-ignore\n');
 git('add','.');git('commit','-qm','base');
 const baseSha=git('rev-parse','HEAD');
 writeFileSync(join(repo,source),'def add(a,b):\n    return a-b\n');git('commit','-qam','head');
 const headSha=git('rev-parse','HEAD');
 writeFileSync(join(repo,source),'def add(a,b):\n    return a+b\n');
 const r=spawnSync('git',['-C',repo,'diff','--binary','HEAD','--'],{windowsHide:true});
 assert.equal(r.status,0);const patch=r.stdout;
 git('add','--',source);const tree=git('write-tree');git('restore','--staged','--worktree','--',source);
 const authorization={version:1,scope:{repository:'oaslananka/example',repositoryId:123,account:'oaslananka',
  number:42,headSha,baseBranch:'main',paths:[source],sonar:null,codacy:true},
  baseSha,headBranch:'fix/quality',validationPolicy:'python-unittest',
  dispatch:{runId:11,workflowSha:'a'.repeat(40),key:'repair-'+'e'.repeat(32)}};
 const candidate={version:1,state:'pending_independent_validation',repository:'oaslananka/example',repositoryId:123,
  number:42,headSha,baseSha,headBranch:'fix/quality',tree,patchSha256:createHash('sha256').update(patch).digest('hex'),
  changedPaths:[source],validationPolicy:'python-unittest',runId:11,publishable:false};
 const contract=readValidationContract({root:repo,headSha,tree,filePaths:[testPath],minimumTests:1,policy:'python-unittest',changedPaths:[source]});
 const plan=prepareValidationPlan({authorization,candidate,contract,independentRun:{workflowSha:'b'.repeat(40),key:'validate-'+'f'.repeat(32)}});
 const args={root:repo,authorization,plan,patch};
 return {root,repo,git,tree,plan,args,source,testPath,headSha};
}
test('independent reconstruction preserves original index and materializes exact blob bytes including export-ignored tests',t=>{
 const f=fixture(t),old=f.git('write-tree');
 const realIndex=join(f.repo,'.git','index'),before=readFileSync(realIndex);
 assert.equal(rebuildValidationTree({...f.args,index:realIndex}),f.tree);
 assert.deepEqual(readFileSync(realIndex),before);
 assert.equal(f.git('write-tree'),old);assert.equal(f.git('status','--porcelain'),'');
 const destination=join(f.root,'snapshot');
 const snapshot=materializeValidationTree({root:f.repo,tree:f.tree,destination});
 assert.equal(readFileSync(join(destination,f.source),'utf8'),'def add(a,b):\n    return a+b\n');
 assert.equal(readFileSync(join(destination,f.testPath),'utf8'),'import unittest\n');
 assert.equal(existsSync(join(destination,'.git')),false);
 assert.deepEqual(observeValidationSnapshot(destination,snapshot,f.plan.contract),{tree:f.tree,files:f.plan.contract.files});
 writeFileSync(join(destination,f.source),'changed');
 assert.throws(()=>observeValidationSnapshot(destination,snapshot,f.plan.contract));
});
test('independent reconstruction rejects a different patch, forged tree and mismatched contract',t=>{
 const f=fixture(t);
 assert.throws(()=>rebuildValidationTree({...f.args,patch:Buffer.from('invalid')}));
 assert.throws(()=>rebuildValidationTree({...f.args,plan:{...f.plan,tree:'c'.repeat(40)}}));
 assert.throws(()=>rebuildValidationTree({...f.args,plan:{...f.plan,contract:{...f.plan.contract,minimumTests:2}}}));
 assert.equal(f.git('status','--porcelain'),'');
});
test('materialization rejects existing destinations, extra files and missing files',t=>{
 const f=fixture(t),destination=join(f.root,'snapshot');
 const args={root:f.repo,tree:f.tree,destination};
 const snapshot=materializeValidationTree(args);
 assert.throws(()=>materializeValidationTree(args));
 writeFileSync(join(destination,'extra.txt'),'extra');
 assert.throws(()=>observeValidationSnapshot(destination,snapshot,f.plan.contract));
 rmSync(join(destination,'extra.txt'));
 rmSync(join(destination,f.testPath));
 assert.throws(()=>observeValidationSnapshot(destination,snapshot,f.plan.contract));
});
test('materialization refuses symlink blobs and case-colliding directory names',t=>{
 const f=fixture(t);
 const id=f.git('rev-parse',f.headSha+':'+f.source);
 f.git('update-index','--add','--cacheinfo','120000,'+id+',link');
 assert.throws(()=>materializeValidationTree({root:f.repo,tree:f.git('write-tree'),destination:join(f.root,'links')}));
 f.git('update-index','--force-remove','--','link');
 f.git('update-index','--add','--cacheinfo','100644,'+id+',SRC/other.py');
 assert.throws(()=>materializeValidationTree({root:f.repo,tree:f.git('write-tree'),destination:join(f.root,'collision')}));
 assert.equal(existsSync(join(f.root,'links')),false);
 assert.equal(existsSync(join(f.root,'collision')),false);
});

test('npm snapshot provides only a verified empty mountpoint for its readonly runtime',t=>{
 const f=fixture(t),destination=join(f.root,'npm-snapshot');
 const snapshot=materializeValidationTree({root:f.repo,tree:f.tree,destination,policy:'npm-ci-test'});
 assert.equal(snapshot.mountpoint,'node_modules');
 assert.deepEqual(observeValidationSnapshot(destination,snapshot,f.plan.contract),{tree:f.tree,files:f.plan.contract.files});
 writeFileSync(join(destination,'node_modules','unexpected.txt'),'fixture');
 assert.throws(()=>observeValidationSnapshot(destination,snapshot,f.plan.contract));
 rmSync(join(destination,'node_modules'),{recursive:true});
 assert.throws(()=>observeValidationSnapshot(destination,snapshot,f.plan.contract));
});
test('materializes standard Next.js route-group and dynamic segment paths from exact Git blobs',t=>{
 const f=fixture(t),route='app/(site)/articles/[slug]/page.tsx';
 const nested=join(f.repo,'app','(site)','articles','[slug]');
 mkdirSync(nested,{recursive:true});
 const original='export default function Page(){return null;}\n';
 writeFileSync(join(nested,'page.tsx'),original);
 f.git('add','--',route);
 const tree=f.git('write-tree'),destination=join(f.root,'next-route-snapshot');
 const snapshot=materializeValidationTree({root:f.repo,tree,destination,policy:'npm-ci-test'});
 assert.equal(snapshot.tree,tree);
 assert.equal(readFileSync(join(destination,...route.split('/')),'utf8'),original);
 assert.deepEqual(observeValidationSnapshot(destination,snapshot,f.plan.contract),{
  tree,files:f.plan.contract.files
 });
 assert.equal(existsSync(join(destination,'.git')),false);
});
