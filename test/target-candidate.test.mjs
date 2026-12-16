import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {prepareTargetCandidate,validateTargetAuthorization,verifyTargetIdentity} from '../src/target-candidate.mjs';

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'oc-target-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const git=(...args)=>{
  const r=spawnSync('git',['-C',root,...args],{encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,r.stderr);return r.stdout;
 };
 git('init','-q');git('config','core.autocrlf','false');
 git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 git('config','commit.gpgsign','false');
 const write=(p,v)=>writeFileSync(join(root,p),v);
 mkdirSync(join(root,'src'));mkdirSync(join(root,'tests'));
 write('src/a.ts','export const a = 1;\n');write('src/b.ts','export const b = 2;\n');
 write('tests/test_a.py','assert True\n');write('package.json','{}\n');
 git('add','.');git('commit','-qm','base');
 const baseSha=git('rev-parse','HEAD').trim();
 write('src/a.ts','export const a = 3;\n');git('commit','-qam','PR head');
 const headSha=git('rev-parse','HEAD').trim();
 const repo='oaslananka/example';
 git('remote','add','origin','https://github.com/'+repo+'.git');
 const scope={repository:repo,repositoryId:123,account:'oaslananka',number:42,headSha,
  baseBranch:'main',paths:['src/a.ts','src/b.ts'],sonar:{project:'example',organization:'oaslananka'},codacy:true};
 const authorization={version:1,scope,baseSha,headBranch:'fix/quality',validationPolicy:'npm-ci-test',
  dispatch:{runId:12,workflowSha:'f'.repeat(40),key:'repair-'+'c'.repeat(32)}};
 const repository={id:123,full_name:repo,owner:{login:'oaslananka'},private:false,archived:false,
  default_branch:'main',permissions:{push:true}};
 const identity={account:{login:'oaslananka'},repository,branch:{name:'fix/quality',protected:false,commit:{sha:headSha}},pr:{number:42,state:'open',draft:false,
  user:{login:'oaslananka',type:'User'},html_url:'https://github.com/'+repo+'/pull/42',
  head:{sha:headSha,ref:'fix/quality',repo:repository},base:{sha:baseSha,ref:'main',repo:repository}}};
 const run={databaseId:12,workflowName:'Remote worker',event:'workflow_dispatch',headSha:authorization.dispatch.workflowSha,
  displayTitle:'Remote worker '+authorization.dispatch.key,attempt:1,url:'https://github.com/parsfilo/oc-worker/actions/runs/12',
  status:'completed',conclusion:'success',jobs:[{status:'completed',conclusion:'success'}]};
 const patchFor=(changes)=>{
  for(const [p,v] of Object.entries(changes))write(p,v);
  const patch=Buffer.from(git('diff','--binary','HEAD','--'));
  git('restore','--worktree','--staged','.');
  return patch;
 };
 const patch=patchFor({'src/a.ts':'export const a = 4;\n'});
 const receiptFor=p=>({version:1,mode:'task',profile:'developer',repository:repo,sha:headSha,
  status:'succeeded',modelOutcome:'succeeded',validation:'passed',patchAvailable:true,modelExecuted:true,
  patchSha256:createHash('sha256').update(p).digest('hex')});
 const args={authorization,identityBefore:identity,observeIdentity:()=>identity,run,receipt:receiptFor(patch),patch,root};
 return {root,git,write,authorization,identity,run,args,patchFor,receiptFor};
}
test('stages exact public target edits as a tree without changing index, HEAD or worktree',t=>{
 const f=fixture(t),before=f.git('write-tree').trim();let observed=0;
 const result=prepareTargetCandidate({...f.args,observeIdentity:()=>{observed++;return f.identity;}});
 assert.equal(observed,1);assert.equal(result.state,'pending_independent_validation');
 assert.equal(result.publishable,false);assert.equal(result.repositoryId,123);
 assert.equal(result.headSha,f.authorization.scope.headSha);assert.equal(result.baseSha,f.authorization.baseSha);
 assert.deepEqual(result.changedPaths,['src/a.ts']);assert.notEqual(result.tree,before);
 assert.equal(f.git('show',result.tree+':src/a.ts'),'export const a = 4;\n');
 assert.equal(f.git('write-tree').trim(),before);
 assert.equal(f.git('rev-parse','HEAD').trim(),f.authorization.scope.headSha);
 assert.equal(f.git('status','--porcelain'),'');
 assert.equal(readFileSync(join(f.root,'src/a.ts'),'utf8'),'export const a = 3;\n');
});
test('multiple approved files and an explicit different test policy are supported',t=>{
 const f=fixture(t),patch=f.patchFor({'src/a.ts':'export const a = 8;\n','src/b.ts':'export const b = 9;\n'});
 const result=prepareTargetCandidate({...f.args,authorization:{...f.authorization,validationPolicy:'python-unittest'},
  patch,receipt:f.receiptFor(patch)});
 assert.deepEqual(result.changedPaths,['src/a.ts','src/b.ts']);
 assert.equal(result.validationPolicy,'python-unittest');assert.equal(result.publishable,false);
});
test('rejects protected branches, unsupported policies and sensitive or ambiguous paths',t=>{
 const f=fixture(t);
 for(const changes of [{headBranch:'main'},{headBranch:'release/v1'},{headBranch:'fix/../x'},{headBranch:'-bad'},{validationPolicy:'shell arbitrary'},{baseSha:'main'}])
  assert.throws(()=>validateTargetAuthorization({...f.authorization,...changes}));
 for(const paths of [['.github/workflows/x.js'],['src/a.ts','src/A.ts'],['src/../a.ts'],['tests/test_a.py'],['src/foo.config.ts'],['package.json'],['src/CON.ts'],['src/a.ts','scripts/install.js']])
  assert.throws(()=>validateTargetAuthorization({...f.authorization,scope:{...f.authorization.scope,paths}}));
});
test('identity requires exact public same-repository owner PR and verified push permission',t=>{
 const f=fixture(t),i=f.identity;
 for(const other of [{...i,branch:{...i.branch,protected:true}},{...i,branch:{...i.branch,commit:{sha:'e'.repeat(40)}}},{...i,account:{login:'parsfilo'}},{...i,repository:{...i.repository,permissions:{push:false}}},
  {...i,repository:{...i.repository,private:true}},{...i,repository:{...i.repository,id:456}},
  {...i,pr:{...i.pr,draft:true}},{...i,pr:{...i.pr,state:'closed'}},{...i,pr:{...i.pr,user:{login:'dependabot[bot]',type:'Bot'}}},
  {...i,pr:{...i.pr,head:{...i.pr.head,repo:{...i.repository,id:456}}}},
  {...i,pr:{...i.pr,base:{...i.pr.base,sha:'e'.repeat(40)}}}])
  assert.throws(()=>verifyTargetIdentity(f.authorization,other));
 assert.throws(()=>prepareTargetCandidate({...f.args,observeIdentity:()=>({...i,pr:{...i.pr,head:{...i.pr.head,sha:'e'.repeat(40)}}})}));
 assert.equal(f.git('status','--porcelain'),'');
});
test('run, attempt, correlation, exact receipt and patch digest are mandatory',t=>{
 const f=fixture(t);
 for(const changes of [{databaseId:13},{headSha:'e'.repeat(40)},{displayTitle:'wrong'},{attempt:2},
  {event:'pull_request'},{status:'in_progress'},{jobs:[]},{url:'https://example.invalid/12'}])
  assert.throws(()=>prepareTargetCandidate({...f.args,run:{...f.run,...changes}}));
 for(const changes of [{repository:'parsfilo/oc-worker'},{sha:'e'.repeat(40)},{profile:'qa'},
  {modelExecuted:false},{patchAvailable:false},{patchSha256:'0'.repeat(64)},{validation:'failed'}])
  assert.throws(()=>prepareTargetCandidate({...f.args,receipt:{...f.args.receipt,...changes}}));
});
test('an interrupted or unvalidated worker result stays non-publishable',t=>{
 const f=fixture(t);
 const result=prepareTargetCandidate({...f.args,
  run:{...f.run,conclusion:'failure',jobs:[{status:'completed',conclusion:'failure'}]},
  receipt:{...f.args.receipt,status:'patch_needs_review',modelOutcome:'provider_limit',validation:'no_package_json'}});
 assert.equal(result.publishable,false);
 assert.equal(result.state,'pending_independent_validation');
});
test('rejects out-of-scope edits, new files, binary patches, excessive changes and remote mismatch',t=>{
 const f=fixture(t);
 for(const patch of [
  f.patchFor({'package.json':'{"scripts":{"test":"true"}}\n'}),
  f.patchFor({'tests/test_a.py':'assert False\n'}),
  f.patchFor({'src/a.ts':Array.from({length:401},(_,i)=>'// line '+i).join('\n')+'\n'}),
  Buffer.from('diff --git a/src/a.ts b/src/a.ts\nGIT binary patch\n'),
  Buffer.from('diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+test\n')])
  assert.throws(()=>prepareTargetCandidate({...f.args,patch,receipt:f.receiptFor(patch)}));
 const mode=Buffer.from('diff --git a/src/a.ts b/src/a.ts\nold mode 100644\nnew mode 100755\n');
 assert.throws(()=>prepareTargetCandidate({...f.args,patch:mode,receipt:f.receiptFor(mode)}));
 f.git('remote','set-url','--push','origin','https://github.com/parsfilo/oc-worker.git');
 assert.throws(()=>prepareTargetCandidate(f.args));
 assert.equal(f.git('status','--porcelain'),'');
});
test('quality dispatch uses exact correlation and collection is not a publication command',()=>{
 const controller=readFileSync(new URL('../scripts/worker-controller.ps1',import.meta.url),'utf8');
 assert.match(controller,/dispatchKey='repair-'/);
 assert.match(controller,/'dispatch_key='\+\$dispatchKey/);
 assert.match(controller,/\$details\.displayTitle -ne \('Remote worker '\+\$dispatchKey\)/);
 const cli=readFileSync(new URL('../scripts/prepare-target-candidate.mjs',import.meta.url),'utf8');
 assert.match(cli,/verifyTargetIdentity\(a,before\)/);
 assert.match(cli,/collectVerifiedModelEvidence\(a,/);
 assert.doesNotMatch(cli,/gh\(\['run','download'/);
 assert.match(cli,/observeIdentity:\(\)=>identity\(a,ghToken\)/);
 assert.match(cli,/GH_TOKEN:token/);
 assert.doesNotMatch(cli,/['"]push['"]|commit-tree|publishCommit/);
});
test('accepts scoped Next.js route-group and dynamic route paths but never arbitrary globs',t=>{
 const f=fixture(t);
 for(const path of ['app/(site)/articles/[slug]/page.tsx',
  'app/admin/(panel)/posts/[id]/page.tsx']){
  assert.doesNotThrow(()=>validateTargetAuthorization({...f.authorization,
   scope:{...f.authorization.scope,paths:[path]}}));
 }
 for(const path of ['app/(site)/../page.tsx','app/(site)/[slug]*.tsx',
  'app/[...slug]/page.tsx','app/(site)/[slug]/my.config.ts']){
  assert.throws(()=>validateTargetAuthorization({...f.authorization,
   scope:{...f.authorization.scope,paths:[path]}}));
 }
});
