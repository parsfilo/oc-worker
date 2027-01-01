import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,mkdirSync,rmSync,symlinkSync,linkSync,lstatSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {validateJointEvidence,jointEvidenceReceipt,protectJointInputs,releaseJointInputs} from '../src/agent/joint-evidence.mjs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {identity,validateJob} from '../src/agent/job.mjs';
import {createFileClient} from '../src/agent/files.mjs';
import {clean,createFeed} from '../src/agent/feed.mjs';
import {applyCarried,collectChange} from '../src/agent/change.mjs';
import {placeSkills} from '../src/agent/skills.mjs';
import {settings} from '../src/agent/opencode.mjs';
import {prepareWorkspace,downloadInputFiles,measureInputs} from '../src/agent/workspace.mjs';
import {cleanEnv,readEnvFile} from '../src/agent/shell.mjs';
import {enforceRuntimeBoundary,parseControlUrl} from '../src/agent/privacy.mjs';

const job=(extra={})=>({
  v:2,
  dataClass:'public',
  workspace:{mode:'git',repository:'example/demo',sha:'a'.repeat(40),visibility:'public'},
  prompt:'Do it',
  models:['opencode/a-free'],
  ...extra
});
const temp=()=>mkdtempSync(join(tmpdir(),'oc-test-'));
const git=(cwd,...a)=>execFileSync('git',['-c','core.autocrlf=false',...a],{cwd,stdio:['ignore','pipe','pipe']}).toString().trim();

function project(){
  const d=temp();git(d,'init','-q','-b','main');git(d,'config','user.name','t');git(d,'config','user.email','t@example.test');
  writeFileSync(join(d,'a.txt'),'one\ntwo\nthree\n');git(d,'add','.');git(d,'commit','-qm','first');
  return {d,sha:git(d,'rev-parse','HEAD')};
}

test('a job takes up to a hundred input files',()=>{
  const files=n=>Array.from({length:n},(_,i)=>({id:'art_'+i,path:'evidence/'+i+'.csv',sha256:'b'.repeat(64),bytes:1,dataClass:'public'}));
  assert.equal(validateJob(job({inputFiles:files(100)})).inputFiles.length,100);
  assert.throws(()=>validateJob(job({inputFiles:files(101)})),err=>err.code==='invalid_job');
});

test('private job validation supports git workspaces, repo-free jobs, and sensible defaults',()=>{
  const j=validateJob(job({
    setup:[{name:'node',run:'npm ci'}],
    checks:['npm test'],
    skills:[{repo:'a/b',path:'skills/x'},{name:'own',content:'text'}],
    inputFiles:[{id:'art_1',path:'evidence/data.csv',sha256:'b'.repeat(64),bytes:120,dataClass:'public'}]
  }));
  assert.equal(j.minutes,45);assert.equal(j.rounds,2);assert.equal(j.patch,true);
  assert.deepEqual(j.setup,[{name:'node',run:'npm ci',minutes:15}]);
  assert.equal(j.inputFiles.length,1);

  const repoFree=validateJob({v:2,dataClass:'synthetic',prompt:'Solve math problem',models:['opencode/a-free'],outputs:['report.md','figures/plot.png']});
  assert.equal(repoFree.workspace.mode,'none');
  assert.equal(repoFree.patch,false);
  assert.deepEqual(repoFree.outputs,['report.md','figures/plot.png']);
});

test('a workspace key is kept, and only as a plain hex name',()=>{
  const free={v:2,dataClass:'synthetic',prompt:'Work',models:['opencode/a-free']};
  assert.equal(validateJob({...free,workspaceKey:'0123456789abcdef'}).workspaceKey,'0123456789abcdef');
  assert.equal('workspaceKey' in validateJob(free),false);
  for(const workspaceKey of ['../0123456789abcdef','ABCDEF0123456789','short',12345678901234567])
    assert.throws(()=>validateJob({...free,workspaceKey}),err=>err.code==='invalid_job');
});

test('invalid jobs, unapproved models, credentials, and boundary violations fail closed',()=>{
  const bad=(raw,code)=>assert.throws(()=>validateJob(raw),err=>err.code===code);
  bad(job({v:3}),'invalid_job');
  bad(job({models:[]}),'invalid_job');
  bad(job({models:['openai/gpt-4o']}),'invalid_job');
  bad(job({skills:[{repo:'a/b',path:'../x'}]}),'invalid_job');
  bad(job({skills:[{repo:'a/b',ref:'--upload-pack=x'}]}),'invalid_job');
  bad(job({outputs:['../x']}),'invalid_job');
  bad(job({minutes:900}),'invalid_job');
  bad(job({prompt:'use ghp_'+'a'.repeat(36)}),'invalid_job');
  bad(job({prompt:'use dp.st.prod.'+'a'.repeat(24)}),'invalid_job');
  bad(job({workspace:{mode:'none'},patch:true}),'invalid_job');
  bad(job({dataClass:'unknown_tier'}),'runtime_boundary_violation');
  bad(job({dataClass:'confidential'}),'runtime_boundary_violation');
  bad(job({workspace:{mode:'git',repository:'org/priv',sha:'a'.repeat(40),visibility:'private'}}),'runtime_boundary_violation');
  // Authorized private runtime accepts private/confidential work while still rejecting credentials in prompts.
  const priv=validateJob(job({
    dataClass:'private',
    workspace:{mode:'git',repository:'org/priv',sha:'a'.repeat(40),visibility:'private',token:'short_lived_scoped_token_12345'}
  }),{runtimeClass:'private'});
  assert.equal(priv.dataClass,'private');
  assert.equal(priv.workspace.visibility,'private');
  assert.throws(()=>enforceRuntimeBoundary({runtimeClass:'public',dataClass:'private'}),err=>err.code==='runtime_boundary_violation');
});

test('runner identity validates only opaque launch_ref and HTTPS control origin',()=>{
  const env={
    GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',
    GITHUB_RUN_ID:'12',GITHUB_REPOSITORY:'me/oc-worker',GITHUB_SHA:'a'.repeat(40),
    GITHUB_ACTOR:'me',GITHUB_TRIGGERING_ACTOR:'me',
    OC_LAUNCH_REF:'lch_0123456789abcdef0123456789abcdef',
    OC_CONTROL_URL:'https://worker.example.com'
  };
  const id=identity(env);
  assert.equal(id.launchRef,env.OC_LAUNCH_REF);
  assert.equal(id.controlUrl,'https://worker.example.com');
  assert.equal(id.runtimeClass,'public');

  for(const change of [
    {GITHUB_ACTOR:'other'},
    {GITHUB_REF:'refs/heads/x'},
    {GITHUB_RUN_ATTEMPT:'2'},
    {OC_LAUNCH_REF:'short'},
    {OC_LAUNCH_REF:'../bad'},
    {OC_CONTROL_URL:'http://worker.example.com'},
    {OC_CONTROL_URL:'https://127.0.0.1:443'},
    {OC_CONTROL_URL:'https://user:pass@worker.example.com'},
    {OC_CONTROL_URL:'https://worker.example.com?token=1'},
    {OC_RUNTIME_CLASS:'superadmin'}
  ]){
    assert.throws(()=>identity({...env,...change}));
  }
  assert.equal(parseControlUrl('http://127.0.0.1:9999',{allowLocal:true}),'http://127.0.0.1:9999');
});

test('feed buffers, restores, and scrubs all credential classes',()=>{
  const f=createFeed(()=>5);f.add('say',{text:'a'});f.add('say',{text:'b'},true);
  assert.equal(f.urgent,true);
  const one=f.take();assert.deepEqual([one.from,one.events.map(e=>e.n)],[1,[1,2]]);assert.equal(f.urgent,false);
  f.restore(one);f.add('say',{text:'c'});
  const two=f.take();assert.deepEqual([two.from,two.events.map(e=>e.n)],[1,[1,2,3]]);

  assert.equal(clean('\x1b[31mred\x1b[0m',10),'red');
  assert.equal(clean('abcdef',4),'abc…');assert.equal(clean('abcdef',4,true),'…def');
  assert.doesNotMatch(clean('x ghs_'+'a'.repeat(36),200),/ghs_/);
  assert.doesNotMatch(clean('x dp.st.'+'a'.repeat(24),200),/dp\.st\./);
  const fakeAws='AKIA'+'IOSFODNN7EXAMPLE';
  assert.doesNotMatch(clean('x '+fakeAws,200),new RegExp(fakeAws));
});

test('the change contains new, edited and deleted text, and leaves out litter, links and binaries',()=>{
  const {d,sha}=project();
  writeFileSync(join(d,'a.txt'),'one\n2\nthree\n');writeFileSync(join(d,'new.txt'),'n\n');
  mkdirSync(join(d,'x/node_modules/p'),{recursive:true});writeFileSync(join(d,'x/node_modules/p/i.js'),'1');
  writeFileSync(join(d,'b.bin'),Buffer.from([0,1,2,0,3]));
  git(d,'add','a.txt');git(d,'commit','-qm','the agent committed');
  const c=collectChange(d,sha);
  assert.match(c.patch,/\+2/);assert.match(c.patch,/new\.txt/);assert.doesNotMatch(c.patch,/node_modules|b\.bin/);
  assert.deepEqual(c.skipped,['b.bin']);
  assert.equal(collectChange(d,sha).sha256,c.sha256);
});

test('an earlier change comes back on a newer version, or leaves markers to resolve',()=>{
  const {d,sha}=project();
  writeFileSync(join(d,'a.txt'),'one\ntwo\nTHREE\n');const {patch}=collectChange(d,sha);
  git(d,'checkout','-q','-f',sha);
  assert.equal(applyCarried(d,patch,temp()),'clean');assert.match(readFileSync(join(d,'a.txt'),'utf8'),/THREE/);
  git(d,'checkout','-q','-f',sha);writeFileSync(join(d,'a.txt'),'one\ntwo\n3\n');git(d,'commit','-qam','other');
  assert.equal(applyCarried(d,patch,temp()),'conflict');assert.match(readFileSync(join(d,'a.txt'),'utf8'),/<{7}/);
  git(d,'checkout','-q','-f','HEAD');
  assert.equal(applyCarried(d,'not a patch',temp()),'no');
});

test('skills come from the job or from a repository, and a missing one is reported',async()=>{
  const {d}=project();mkdirSync(join(d,'skills/lint'),{recursive:true});writeFileSync(join(d,'skills/lint/SKILL.md'),'---\nname: lint\n---\nx');
  git(d,'add','.');git(d,'commit','-qm','skill');
  const at=temp(),seen=[];
  const dirs=await placeSkills([{name:'own',content:'# How we test\nRun it.'},{repo:'o/r',path:'skills/lint'},{repo:'o/r',path:'nope'}],at,(n,ok)=>seen.push([n,ok]),()=>d);
  assert.deepEqual(seen,[['own',true],['o/r/skills/lint',true],['o/r/nope',false]]);
  assert.equal(dirs.length,1);
  assert.match(readFileSync(join(dirs[0],'own/SKILL.md'),'utf8'),/^---\nname: own\ndescription: "How we test"/);
  assert.ok(existsSync(join(dirs[0],'lint/SKILL.md')));
});

test('job settings are kept, but sharing and updates stay off',()=>{
  const s=settings({models:['opencode/a'],plugins:['p@1'],mcp:{app:{type:'local',command:['x']}},config:{share:'auto',agents:{helper:{system:'h'}},permissions:[{action:'websearch',resource:'*',effect:'deny'}]}},['/s']);
  assert.equal(s.share,'disabled');assert.equal(s.update,'disable');assert.deepEqual(s.plugins,['p@1']);assert.equal(s.mcp.servers.app.command[0],'x');
  assert.deepEqual(s.permissions.map(p=>p.action),['*','websearch','question','opencode_api']);assert.deepEqual(s.skills,['/s']);assert.equal(s.agents.helper.system,'h');assert.deepEqual(s.agents.helper.permissions.at(-1),{action:'opencode_api',resource:'*',effect:'deny'});
});

test('nothing the agent starts sees OIDC, GitHub, Doppler, or control-plane variables',()=>{
  const env=cleanEnv({
    PATH:'/bin',ACTIONS_RUNTIME_TOKEN:'t',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'oidc',ACTIONS_ID_TOKEN_REQUEST_URL:'https://oidc',
    GITHUB_ENV:'f',OC_CONTROL_URL:'https://x',OC_LAUNCH_REF:'l',['DOPPLER'+'_TOKEN']:'dp',GIT_ASKPASS:'/tmp/a',INPUT_X:'i',HOME:'/h'
  });
  assert.deepEqual(env,{PATH:'/bin',HOME:'/h',CI:'true'});
  const f=join(temp(),'env');writeFileSync(f,'DISPLAY=:9\nPATH=/opt/k/bin\nOC_OUT=/evil\nbad line\n');
  assert.deepEqual(readEnvFile(f,env),{PATH:'/opt/k/bin:/bin',HOME:'/h',CI:'true',DISPLAY:':9'});
});

test('Git bundle requires exact HEAD and repo-free preparation remains available',async()=>{
  const root=mkdtempSync(join(tmpdir(),'oc-git-bundle-'));
  const dirs={root,state:join(root,'state'),out:join(root,'out'),inputs:join(root,'inputs'),target:join(root,'project')};
  const workspace={mode:'git',repository:'example/project',sha:'a'.repeat(40),visibility:'private',bundleArtifactId:'art_test',bundleSha256:'b'.repeat(64)};
  await assert.rejects(prepareWorkspace({
    workspace,dirs,runtimeClass:'private',
    fileClient:{async downloadAndExtractArchive(){ writeFileSync(join(dirs.target,'README.md'),'synthetic'); }}
  }),e=>e.code==='workspace_failed');
  assert.deepEqual(await prepareWorkspace({workspace:{mode:'none'},dirs}),{mode:'none',targetSha:null});
});


test('PDF source URL is declared metadata, not a fetched or credential-bearing URL',()=>{
  const doc={id:'art_pdf',path:'doc.pdf',sha256:'b'.repeat(64),dataClass:'public'};
  assert.equal(validateJob(job({inputFiles:[{...doc,sourceUrl:'https://example.test/doc.pdf'}]})).inputFiles[0].sourceUrl,'https://example.test/doc.pdf');
  const fakeCredentials=new URL('https://example.test/doc');fakeCredentials.username='test-user';fakeCredentials.password='synthetic-fixture';
  for(const sourceUrl of ['file:///tmp/doc.pdf','http://example.test/doc',fakeCredentials.href,'https://example.test/doc#private']){
    assert.throws(()=>validateJob(job({inputFiles:[{...doc,sourceUrl}]})),err=>err.code==='invalid_job');
  }
});

test('owner source reaches a public runtime only as a filtered bundle without a credential',()=>{
  const bundle={mode:'git',repository:'x/y',sha:'a'.repeat(40),visibility:'private',bundleArtifactId:'art_b',bundleSha256:'b'.repeat(64)};
  const make=(workspace,over={})=>validateJob({v:2,dataClass:'owner_source',workspace,prompt:'Work',models:['opencode/a-free'],...over},{runtimeClass:'public'});
  assert.equal(make(bundle).dataClass,'owner_source');
  const denied=err=>err.code==='runtime_boundary_violation';
  const {bundleArtifactId,bundleSha256,...bare}=bundle;
  assert.throws(()=>make(bare),denied);
  assert.throws(()=>make({mode:'none'}),denied);
  assert.throws(()=>make({...bundle,visibility:'public'}),denied);
  assert.throws(()=>make({...bundle,token:'t'.repeat(20)}),denied);
  assert.throws(()=>make(bundle,{dataClass:'private'}),denied);
  const file={id:'art_1',path:'a.txt',sha256:'c'.repeat(64),dataClass:'owner_source'};
  assert.equal(make(bundle,{inputFiles:[file]}).inputFiles.length,1);
  assert.throws(()=>validateJob({v:2,dataClass:'synthetic',prompt:'Work',models:['opencode/a-free'],inputFiles:[file]},{runtimeClass:'public'}),denied);
});

test('a crash nobody caught writes a fixed code and none of its text',()=>{
  const url=new URL('../src/agent/privacy.mjs',import.meta.url).href;
  for(const crash of ["setTimeout(()=>{throw new Error('canary-text')},1)","Promise.reject(new Error('canary-text'))","process.emitWarning('canary-text');setTimeout(()=>JSON.parse('canary-text'),20)"]){
    const r=spawnSync(process.execPath,['--input-type=module','-e',`import {quietCrashes} from '${url}';quietCrashes();${crash};setTimeout(()=>{},2000)`],{encoding:'utf8'});
    assert.equal(r.status,1);
    assert.doesNotMatch(r.stdout+r.stderr,/canary/);
    assert.equal(r.stdout.trim(),'[worker] state=failed code=execution_error');
  }
});

const manifestFor=members=>({v:1,digest:createHash('sha256').update(JSON.stringify(members)).digest('hex'),members});
const hashBytes=data=>createHash('sha256').update(data).digest('hex');
test('joint evidence manifest admits exact bounded >30 raw inputs only, rejects unsafe scope or path tricks',()=>{
  const members=Array.from({length:58},(_,i)=>({id:'art-'+i,path:'file-'+String(i).padStart(2,'0')+'.txt',version:1,sha256:hashBytes('raw-'+i),bytes:('raw-'+i).length,dataClass:'public',role:'current'}));
  const joint=manifestFor(members);
  const base={v:2,dataClass:'synthetic',workspace:{mode:'none'},prompt:'Independent joint proof',models:['opencode/a-free'],outputs:['verdict.json'],patch:false,inputFiles:[],jointEvidence:joint};
  assert.equal(validateJob(base).inputFiles.length,58);
  assert.deepEqual(validateJob(base).jointEvidence,joint);
  assert.throws(()=>validateJob({...base,inputFiles:members.slice(0,31)}),err=>err.code==='invalid_job');
  assert.throws(()=>validateJob({...base,dataClass:'private'},{runtimeClass:'private'}),err=>err.code==='invalid_job');
  assert.throws(()=>validateJob({...base,outputs:['report.md']}),err=>err.code==='invalid_job');
  assert.throws(()=>validateJob({...base,jointEvidence:{...joint,digest:'0'.repeat(64)}}),err=>err.code==='invalid_job');
  for(const bad of [
    {...members[0],path:'../escape'}, {...members[0],path:'/escape'}, {...members[0],path:'file-01.txt'},
    {...members[0],path:'FILE-01.TXT'}, {...members[0],path:'file-01.txt/child'},
    {...members[0],dataClass:'private'}, {...members[0],version:0}, {...members[0],bytes:50*1024*1024+1}
  ])assert.throws(()=>validateJointEvidence(manifestFor([bad,...members.slice(1)])),err=>err.code==='invalid_job');
  const sizeMembers=[31_650_928,31_000_000,14_302_131,...Array(36).fill(1)].map((bytes,i)=>({...members[0],id:'art-'+i,path:'f'+String(i).padStart(2,'0'),bytes}));
  assert.equal(validateJointEvidence(manifestFor(sizeMembers)).members.reduce((n,m)=>n+m.bytes,0),76_953_095);
  const twoMax=[{...members[0],bytes:50*1024*1024},{...members[1],bytes:50*1024*1024}];
  assert.equal(validateJointEvidence(manifestFor(twoMax)).members.length,2);
  assert.throws(()=>validateJointEvidence(manifestFor([...twoMax,{...members[2],bytes:1}])),err=>err.code==='invalid_job');
  assert.throws(()=>validateJointEvidence(manifestFor(Array.from({length:101},(_,i)=>({...members[0],path:'f'+String(i).padStart(3,'0'),id:'art-'+i})))),err=>err.code==='invalid_job');
});
test('joint evidence worker measures all actual bytes and denies missing/corrupt/extra/linked paths',async()=>{
  const d=temp();
  try{
    const data=Buffer.from('exact sample'),members=[{id:'art-1',path:'a/sample.txt',version:1,sha256:hashBytes(data),bytes:data.length,dataClass:'public',role:'historical'},
      {id:'art-2',path:'b/sample.txt',version:2,sha256:hashBytes(data),bytes:data.length,dataClass:'public',role:'current'}];
    const joint=validateJointEvidence(manifestFor(members));
    const placed=await downloadInputFiles({inputFiles:joint.members,dirs:{inputs:d},fileClient:{downloadFile:async()=>data}});
    const measured=()=>measureInputs(placed,d);
    assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,true);
    writeFileSync(join(d,'extra.txt'),'unexpected');assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,false);rmSync(join(d,'extra.txt'));
    writeFileSync(join(d,'a/sample.txt'),'changed bytes');assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,false);writeFileSync(join(d,'a/sample.txt'),data);
    rmSync(join(d,'a/sample.txt'));assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,false);
    if(process.platform!=='win32'){symlinkSync(join(d,'b/sample.txt'),join(d,'a/sample.txt'));assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,false);rmSync(join(d,'a/sample.txt'));linkSync(join(d,'b/sample.txt'),join(d,'a/sample.txt'));assert.equal(jointEvidenceReceipt(joint,d,measured()).complete,false);rmSync(join(d,'a/sample.txt'))}
    await assert.rejects(downloadInputFiles({inputFiles:joint.members.slice(0,1),dirs:{inputs:d},fileClient:{downloadFile:async()=>Buffer.alloc(data.length)}}),err=>err.code==='artifact_integrity_failed');
    let called=false;await assert.rejects(downloadInputFiles({inputFiles:joint.members,dirs:{inputs:d},deadlineAt:Date.now()-1,fileClient:{downloadFile:async()=>{called=true;return data}}}),err=>err.code==='artifact_rejected');assert.equal(called,false);
  }finally{rmSync(d,{recursive:true,force:true})}
});

test('joint preparation deadline also bounds the actual HTTPS file client before any request',async()=>{
  let called=false;
  const client=createFileClient({controlUrl:'http://127.0.0.1:8765',filesUrl:'http://127.0.0.1:8765/worker/v1/files',sessionId:'ws-deadline',sessionToken:'fixture-session-token',allowLocal:true,fetchImpl:async()=>{called=true;throw Error('unexpected request')}});
  await assert.rejects(client.downloadFile({artifactId:'art-1',expectedSha256:'a'.repeat(64),deadlineAt:Date.now()-1}),err=>err.code==='artifact_rejected');
  assert.equal(called,false);
});

test('joint inputs are protected against incidental caches; cleanup restores only expected real directories',async()=>{
  const d=temp();
  try{
    const data=Buffer.from('exact sample'),members=[{id:'art-1',path:'a/sample.txt',version:1,sha256:hashBytes(data),bytes:data.length,dataClass:'public',role:'current'}];
    const joint=validateJointEvidence(manifestFor(members));
    const placed=await downloadInputFiles({inputFiles:joint.members,dirs:{inputs:d},fileClient:{downloadFile:async()=>data}});
    protectJointInputs(joint,d);
    if(process.platform!=='win32'){
      assert.equal(lstatSync(join(d,'a/sample.txt')).mode&0o777,0o444);
      assert.equal(lstatSync(join(d,'a')).mode&0o777,0o555);
      assert.equal(lstatSync(d).mode&0o777,0o555);
      if(process.getuid?.()!==0)assert.throws(()=>mkdirSync(join(d,'a','__pycache__')),/EACCES/);
    }
    assert.equal(jointEvidenceReceipt(joint,d,measureInputs(placed,d)).complete,true);
    releaseJointInputs(joint,d);
    if(process.platform!=='win32')assert.equal(lstatSync(join(d,'a')).mode&0o777,0o700);
    mkdirSync(join(d,'a','__pycache__'));assert.equal(jointEvidenceReceipt(joint,d,measureInputs(placed,d)).complete,false);
  }finally{try{chmodSync(d,0o700);chmodSync(join(d,'a'),0o700)}catch{}rmSync(d,{recursive:true,force:true})}
});

test('declared diagnostic bundle retains exact bounded UTF-8 bytes and rejects unsafe/oversized scratch',async()=>{
  const {bundleDiagnostics}=await import('../src/agent/diagnostic-bundle.mjs');
  const root=temp();
  try{
    mkdirSync(join(root,'scratch'));writeFileSync(join(root,'report.md'),'final');
    const input=Buffer.from('\uFEFFα\r\nβ\n');writeFileSync(join(root,'scratch','log.txt'),input);
    writeFileSync(join(root,'unknown.txt'),'substantive');
    let out=bundleDiagnostics(root,['report.md']);
    assert.deepEqual(out.finals,['report.md']);assert.deepEqual(out.unexpected,['unknown.txt']);
    const bundle=JSON.parse(out.raw.toString('utf8'));assert.deepEqual(Buffer.from(bundle.files[0].text),input);
    assert.equal(bundle.files[0].sha256,createHash('sha256').update(input).digest('hex'));
    writeFileSync(join(root,'scratch','bad.bin'),Buffer.from([0xff]));
    assert.throws(()=>bundleDiagnostics(root,['report.md']));rmSync(join(root,'scratch','bad.bin'));
    for(let i=0;i<20;i++)writeFileSync(join(root,'scratch','extra'+i+'.txt'),'x');
    assert.throws(()=>bundleDiagnostics(root,['report.md']),/count/);
    const link=join(root,'root-link');symlinkSync(root,link,'dir');assert.throws(()=>bundleDiagnostics(link,['report.md']),/Unsafe diagnostic output root/);rmSync(link);
    const base={workspace:{mode:'none'},dataClass:'public',outputs:['report.md'],diagnosticBundle:true};
    assert.equal(validateJob(job(base)).diagnosticBundle,true);
    assert.throws(()=>validateJob(job({...base,dataClass:'private'})));
    assert.throws(()=>validateJob(job({...base,outputs:['report.md','scratch/a.txt']})));
  }finally{rmSync(root,{recursive:true,force:true})}
});

test('fixed raw repack job is explicitly model-free, public, exact input/output and no arbitrary commands',()=>{
  const refs=[{id:'art-'+'1'.repeat(32),path:'one.csv',sha256:'a'.repeat(64),bytes:3},{id:'art-'+'2'.repeat(32),path:'two.csv',sha256:'b'.repeat(64),bytes:4},{id:'art-'+'3'.repeat(32),path:'prior-report.md',sha256:'c'.repeat(64),bytes:300}];
  const raw={v:2,dataClass:'synthetic',workspace:{mode:'none'},prompt:'',models:[],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:['report.md'],patch:false,minutes:5,inputFiles:refs.map(f=>({...f,dataClass:'synthetic'})),rawRepack:{recipe:'raw-xz-repack-v1',digest:'d'.repeat(64),inputs:refs.slice(0,2),prior:refs[2]}};
  assert.deepEqual(validateJob(raw).rawRepack,raw.rawRepack);
  for(const override of [{prompt:'work',models:['opencode/a']},{models:['opencode/a']},{setup:[{name:'command',run:'echo bad'}]},{checks:['echo bad']},{config:{arbitrary:true}},{terminalAllowed:true},{outputs:['report.md','extra.txt']},{inputFiles:raw.inputFiles.slice(0,2)},{rawRepack:{...raw.rawRepack,recipe:'arbitrary'}},{rawRepack:{...raw.rawRepack,inputs:[refs[0],refs[0]]}},{dataClass:'private'}]){
    assert.throws(()=>validateJob({...raw,...override}));
  }
});

test('native model diagnostic is fixed synthetic public one-model job, no arbitrary instructions or tools',()=>{
  const raw={v:2,dataClass:'synthetic',workspace:{mode:'none'},prompt:'',models:['opencode/a-free'],setup:[],checks:[],skills:[],inputFiles:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:1,minutes:5,nativeModelDiagnostic:'native-model-diagnostic-v1'};
  assert.equal(validateJob(raw).nativeModelDiagnostic,raw.nativeModelDiagnostic);
  for(const override of [{v:1},{dataClass:'public'},{dataClass:'private'},{workspace:{mode:'git',repository:'example/demo',sha:'a'.repeat(40),visibility:'public'}},{prompt:'arbitrary'},{models:[]},{models:['opencode/a-free','opencode/b-free']},{setup:[{name:'command',run:'echo bad'}]},{checks:['echo bad']},{skills:[{name:'one',content:'bad'}]},{plugins:['external']},{mcp:{transfer:{}}},{config:{arbitrary:true}},{terminalAllowed:true},{outputs:['report.md']},{patch:true},{rounds:2},{minutes:60},{effort:'high'},{nativeModelDiagnostic:'other'}]){
    assert.throws(()=>validateJob({...raw,...override}),undefined,JSON.stringify(override));
  }
  assert.throws(()=>validateJob(raw,{runtimeClass:'private'}));
});
