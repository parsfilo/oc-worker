import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {identity,packJob,unpackJob} from '../src/agent/job.mjs';
import {derive,openBox,openBytes,openMail,sealBytes,sealMail} from '../src/agent/mail.mjs';
import {receiveKit,sealReport} from '../src/agent/kit.mjs';
import {clean,createFeed} from '../src/agent/feed.mjs';
import {createPace} from '../src/agent/pace.mjs';
import {applyCarried,collectChange} from '../src/agent/change.mjs';
import {placeSkills} from '../src/agent/skills.mjs';
import {settings} from '../src/agent/opencode.mjs';
import {cleanEnv,readEnvFile} from '../src/agent/shell.mjs';

const keys=generateKeyPairSync('x25519'),peer=keys.publicKey.export({format:'jwk'}).x;
const job=(extra={})=>({v:1,prompt:'Do it',models:['opencode/a-free'],peer,...extra});
const temp=()=>mkdtempSync(join(tmpdir(),'oc-test-'));
const git=(cwd,...a)=>execFileSync('git',['-c','core.autocrlf=false',...a],{cwd,stdio:['ignore','pipe','pipe']}).toString().trim();
function project(){
  const d=temp();git(d,'init','-q','-b','main');git(d,'config','user.name','t');git(d,'config','user.email','t@example.test');
  writeFileSync(join(d,'a.txt'),'one\ntwo\nthree\n');git(d,'add','.');git(d,'commit','-qm','first');
  return {d,sha:git(d,'rev-parse','HEAD')};
}

test('a job survives packing and gets sensible defaults',()=>{
  const j=unpackJob(packJob(job({setup:[{name:'node',run:'npm ci'}],checks:['npm test'],skills:[{repo:'a/b',path:'skills/x'},{name:'own',content:'text'}]})));
  assert.equal(j.minutes,45);assert.equal(j.rounds,2);assert.equal(j.patch,true);
  assert.deepEqual(j.setup,[{name:'node',run:'npm ci',minutes:15}]);
  assert.deepEqual(j.skills,[{repo:'a/b',path:'skills/x'},{name:'own',content:'text'}]);
});
test('a bad job is refused with the reason',()=>{
  const bad=(extra,why)=>assert.throws(()=>unpackJob(packJob(job(extra))),why);
  bad({v:2},/version/);bad({models:[]},/needs a model/);bad({models:['openai/gpt']},/model/);
  bad({skills:[{repo:'a/b',path:'../x'}]},/skill source/);bad({skills:[{repo:'a/b',ref:'--upload-pack=x'}]},/skill source/);
  bad({outputs:['../x']},/output/);bad({peer:'x'},/peer/);bad({minutes:900},/minutes/);
  bad({prompt:'use ghp_'+'a'.repeat(36)},/credential/);
  assert.throws(()=>unpackJob('%%%'),/encoding/);
});
test('only the owner of the worker repository can start a run on main',()=>{
  const env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'12',
    GITHUB_REPOSITORY:'me/oc-worker',GITHUB_SHA:'a'.repeat(40),GITHUB_ACTOR:'me',GITHUB_TRIGGERING_ACTOR:'me',OC_TARGET_REPO:'x/y',OC_TARGET_SHA:'b'.repeat(40),OC_DISPATCH_KEY:'repair-'+'c'.repeat(32)};
  assert.equal(identity(env).target,'x/y');
  for(const change of [{GITHUB_ACTOR:'other'},{GITHUB_REF:'refs/heads/x'},{GITHUB_RUN_ATTEMPT:'2'},{OC_TARGET_SHA:'main'},{OC_TARGET_REPO:'x'},{OC_DISPATCH_KEY:'k'}])
    assert.throws(()=>identity({...env,...change}),/Invalid job/);
});
test('messages open only with the key of this run, in order and once',()=>{
  const box=openBox(peer,'me/oc-worker#12');
  const mine=derive(keys.privateKey,box.peer,'me/oc-worker#12');
  const packet=sealMail(mine,'me/oc-worker#12',[{seq:1,op:'say',text:'hi'},{seq:2,op:'exec',text:'ls',minutes:500}]);
  assert.deepEqual(openMail(box.key,box.scope,packet,0),[{seq:1,op:'say',text:'hi'},{seq:2,op:'exec',text:'ls',minutes:60}]);
  assert.deepEqual(openMail(box.key,box.scope,packet,1).map(m=>m.seq),[2]);
  assert.deepEqual(openMail(box.key,box.scope,sealMail(mine,box.scope,[{seq:3,op:'say',text:'late'}]),1),[]);
  assert.deepEqual(openMail(box.key,'me/oc-worker#13',packet,0),[]);
  assert.deepEqual(openMail(openBox(peer,box.scope).key,box.scope,packet,0),[]);
  assert.deepEqual(openMail(box.key,box.scope,'oc-agent-v1 broken',0),[]);
});
test('a frame that could not be sent is sent again with the same numbers',()=>{
  const f=createFeed(()=>5);f.add('say',{text:'a'});f.add('say',{text:'b'},true);
  assert.equal(f.urgent,true);
  const one=f.take();assert.deepEqual([one.from,one.events.map(e=>e.n)],[1,[1,2]]);assert.equal(f.urgent,false);
  f.restore(one);f.add('say',{text:'c'});
  const two=f.take();assert.deepEqual([two.from,two.events.map(e=>e.n)],[1,[1,2,3]]);
  f.add('say',{text:'x'.repeat(50)});f.add('say',{text:'y'});
  assert.equal(f.take(60).events.length,1);assert.equal(f.take(60).from,5);
});
test('text is cut, stripped of colours and never carries a token',()=>{
  assert.equal(clean('\x1b[31mred\x1b[0m',10),'red');
  assert.equal(clean('abcdef',4),'abc…');assert.equal(clean('abcdef',4,true),'…def');
  assert.doesNotMatch(clean('x ghs_'+'a'.repeat(36),200),/ghs_/);
});
test('reports are spread over the whole run and news goes first',()=>{
  const p=createPace({deadline:3600_000,frames:300});
  p.sent(0);assert.equal(p.due(2000,true),false);assert.equal(p.due(3100,true),true);
  assert.equal(p.due(19000,false),false);assert.equal(p.due(20100,false),true);
  const poor=createPace({deadline:3600_000,frames:10});poor.sent(0);
  assert.equal(poor.due(60_000,false),false);assert.equal(poor.due(401_000,false),true);
  const none=createPace({deadline:10,frames:1});none.sent(0);assert.equal(none.due(9e9,true),false);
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
  const s=settings({models:['opencode/a'],plugins:['p@1'],mcp:{kicad:{type:'local',command:['x']}},config:{share:'auto',agents:{helper:{system:'h'}},permissions:[{action:'websearch',resource:'*',effect:'deny'}]}},['/s']);
  assert.equal(s.share,'disabled');assert.equal(s.update,'disable');assert.deepEqual(s.plugins,['p@1']);assert.equal(s.mcp.servers.kicad.command[0],'x');
  assert.deepEqual(s.permissions.map(p=>p.action),['*','websearch','question']);assert.deepEqual(s.skills,['/s']);assert.equal(s.agents.helper.system,'h');
});
test('nothing the agent starts sees the runner channel, and setup can add variables',()=>{
  const env=cleanEnv({PATH:'/bin',ACTIONS_RUNTIME_TOKEN:'t',ACTIONS_RESULTS_URL:'u',GITHUB_ENV:'f',OC_JOB:'j',INPUT_X:'i',HOME:'/h'});
  assert.deepEqual(env,{PATH:'/bin',HOME:'/h',CI:'true'});
  const f=join(temp(),'env');writeFileSync(f,'DISPLAY=:9\nPATH=/opt/k/bin\nOC_OUT=/evil\nbad line\n');
  assert.deepEqual(readEnvFile(f,env),{PATH:'/opt/k/bin:/bin',HOME:'/h',CI:'true',DISPLAY:':9'});
});

function kitFile(){
  const d=temp();mkdirSync(join(d,'audit'));writeFileSync(join(d,'audit/SKILL.md'),'---\nname: audit\n---\nPrivate words');
  const file=execFileSync('tar',['-czf','-','audit'],{cwd:d});
  return {file,kit:{name:'own-skills',sha256:createHash('sha256').update(file).digest('hex')}};
}
test('a job may name a kit, and only with its digest',()=>{
  const kit={name:'own-skills',sha256:'a'.repeat(64)};
  assert.deepEqual(unpackJob(packJob(job({kit}))).kit,kit);
  assert.equal(unpackJob(packJob(job())).kit,undefined);
  for(const bad of [{name:'../x',sha256:kit.sha256},{name:'x',sha256:'abc'},'x'])assert.throws(()=>unpackJob(packJob(job({kit:bad}))),/kit/);
});
test('a kit is unpacked only when it opens with the key of this run and matches its digest',async()=>{
  const {file,kit}=kitFile(),box=openBox(peer,'me/oc-worker#12'),mine=derive(keys.privateKey,box.peer,box.scope);
  const good=sealBytes(mine,box.scope+'#kit',file),get=async(answers,k=kit)=>{
    const dir=join(temp(),'kit');let i=0;
    const at=await receiveKit({kit:k,box,dir,read:async()=>answers[Math.min(i++,answers.length-1)],wait:40,pause:5});
    return at&&readFileSync(join(at,'audit/SKILL.md'),'utf8');
  };
  assert.match(await get([null,null,good]),/Private words/);
  assert.equal(await get([null]),null);
  assert.equal(await get([sealBytes(mine,box.scope,file)]),null);
  assert.equal(await get([sealBytes(derive(keys.privateKey,box.peer,'me/oc-worker#13'),box.scope+'#kit',file)]),null);
  assert.equal(await get([good],{...kit,sha256:'0'.repeat(64)}),null);
});
test('reports of a run with a kit show nothing to a reader without the key',()=>{
  const box=openBox(peer,'me/oc-worker#12'),mine=derive(keys.privateKey,box.peer,box.scope),files={'frame.json':'{"text":"Private words"}'};
  const sealed=sealReport(box,files);
  assert.deepEqual(Object.keys(sealed),['sealed.json']);assert.doesNotMatch(sealed['sealed.json'],/Private|frame/);
  const outer=JSON.parse(sealed['sealed.json']);assert.equal(outer.peer,box.peer);
  assert.deepEqual(JSON.parse(gunzipSync(openBytes(mine,box.scope+'#report',Buffer.from(outer.box,'base64'))).toString()),files);
  assert.equal(openBytes(mine,box.scope+'#kit',Buffer.from(outer.box,'base64')),null);
});
