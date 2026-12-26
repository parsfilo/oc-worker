import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createFeed} from '../src/agent/feed.mjs';
import {inOrder,probeModels} from '../src/agent/probe.mjs';
import {runJob} from '../src/agent/run.mjs';
import {runShell} from '../src/agent/shell.mjs';
const git=(cwd,...a)=>execFileSync('git',a,{cwd,stdio:['ignore','pipe','pipe']}).toString().trim();
// The scripted agent works in the folders of the run it belongs to.
let here;
function computer(){
  const root=mkdtempSync(join(tmpdir(),'oc-run-')),target=join(root,'project');
  mkdirSync(target);mkdirSync(join(root,'state'));
  git(target,'init','-q','-b','main');writeFileSync(join(target,'a.txt'),'one\n');git(target,'add','.');
  git(target,'-c','user.name=t','-c','user.email=t@example.test','commit','-qm','first');
  here={root,target,out:join(root,'out'),state:join(root,'state')};
  return {dirs:here,sha:git(target,'rev-parse','HEAD')};
}
/** Stands in for OpenCode: `script` answers every prompt and reports what the agent did. */
function agent(script){
  const queue=[],calls=[];let wake=()=>{},n=0;
  const emit=(type,data={})=>{queue.push({type,data:{sessionID:'s1',...data}});wake()};
  return {calls,emit,server:{
    async *events(){for(;;){while(queue.length)yield queue.shift();await new Promise(r=>{wake=r})}},
    effort:async()=>undefined,create:async m=>{calls.push(['create',m]);return 's1'},use:async(id,m)=>{calls.push(['use',m])},
    interrupt:async()=>{calls.push(['interrupt']);emit('session.execution.interrupted')},allow:async(id,r)=>{calls.push(['allow',r])},
    say:async(id,text)=>{calls.push(['say',text]);emit('session.execution.started');await script({text,n:n++,emit})},stop(){calls.push(['stop'])}
  }};
}
async function run(extra,script,mails=[]){
  const c=computer(),a=agent(script),feed=createFeed();
  const job={v:1,prompt:'Task',models:['opencode/one','opencode/two'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:true,rounds:2,minutes:1,...extra};
  const result=await runJob({job,id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},
    feed,start:async()=>a.server,tick:15,mail:async after=>mails.filter(m=>m.seq>after&&(!m.when||m.when())).slice(0,1)});
  return {result,calls:a.calls,events:feed.take(1e9).events,...c};
}
const done=emit=>{emit('session.text.ended',{text:'All done.'});emit('session.execution.succeeded')};

test('the computer is prepared, the agent works, and the checks prove it',async()=>{
  const r=await run({setup:[{name:'tool',run:'echo ready; echo "TOOL=yes" >> "$OC_ENV"; echo x > built.txt',minutes:1}],checks:['test "$TOOL" = yes','grep -q two a.txt']},({n,emit,text})=>{
    if(n===0){assert.match(text,/^Task/);writeFileSync(join(here.target,'opencode.json'),'{}');writeFileSync(join(here.target,'own.txt'),'mine\n')}
    if(n===1){assert.match(text,/\$ grep -q two a\.txt\nexit 1/);writeFileSync(join(here.target,'a.txt'),'two\n')}
    else writeFileSync(join(here.target,'a.txt'),'none\n');
    done(emit);
  });
  assert.equal(r.result.status,'done');assert.deepEqual(r.result.checks.map(c=>c.code),[0,0]);
  assert.match(r.result.diff,/\+two/);assert.match(r.result.diff,/own\.txt/);assert.doesNotMatch(r.result.diff,/built\.txt|opencode\.json/);assert.equal(r.result.summary,'All done.');
  assert.deepEqual(r.events.filter(e=>e.k==='setup').map(e=>[e.name,e.code]),[['tool',0]]);
});
test('a model that hits its limit is replaced and the work goes on',async()=>{
  const r=await run({patch:false},({n,emit})=>{
    if(n===0)emit('session.execution.failed',{error:{type:'provider.free-limit',message:'enough'}});else done(emit);
  });
  assert.equal(r.result.status,'done');assert.deepEqual(r.result.tried,['opencode/one','opencode/two']);
  assert.deepEqual(r.calls.filter(c=>c[0]==='use'),[['use','opencode/two']]);
  const none=await run({patch:false,models:['opencode/one']},({emit})=>emit('session.execution.failed',{error:{type:'provider.quota'}}));
  assert.equal(none.result.status,'model_limit');
});
test('a message reaches the agent, a command runs on the computer, and stop ends it',async()=>{
  let release;
  const r=await run({patch:false},({n,emit})=>{if(n===0)release=true;},[
    {seq:1,op:'exec',text:'yes | head -1; false; echo hello from here',when:()=>release},{seq:2,op:'say',text:'Look at b'},{seq:3,op:'stop',text:''}]);
  assert.equal(r.result.status,'stopped');
  assert.ok(r.calls.some(c=>c[0]==='say'&&/Message from the manager:\nLook at b/.test(c[1])));
  const exec=r.events.find(e=>e.k==='exec');assert.equal(exec.code,0);assert.match(exec.out,/hello from here/);
  assert.deepEqual(r.events.filter(e=>e.k==='ack').map(e=>[e.seq,e.ok]),[[1,true],[2,true],[3,true]]);
});
test('the agent hears that time is running out, and a late one is stopped',async()=>{
  const c=computer(),a=agent(({text,emit})=>{if(/minutes are left/.test(text))setTimeout(()=>done(emit),20)}),feed=createFeed();
  let clock=0;
  const result=await runJob({job:{v:1,prompt:'Task',models:['opencode/one'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:0,minutes:30},
    id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,quiet:1e12,now:()=>clock+=4000,mail:async()=>[]});
  assert.equal(result.status,'done');assert.equal(a.calls.filter(x=>x[0]==='say').length,2);
});
test('a command that would outlast the computer is cut short in time for the agent to finish',async()=>{
  const c=computer(),feed=createFeed();let clock=0;
  const a=agent(({text,emit,n})=>{
    if(n===0)emit('session.tool.input.started',{id:'t1',name:'shell'});
    else if(/minutes are left/.test(text)&&a.calls.some(x=>x[0]==='interrupt'))setTimeout(()=>done(emit),20);
  });
  const result=await runJob({job:{v:1,prompt:'Task',models:['opencode/one'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:0,minutes:30},
    id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,quiet:1e12,now:()=>clock+=4000,mail:async()=>[]});
  assert.equal(result.status,'done');assert.ok(a.calls.some(x=>x[0]==='interrupt'));
});
test('a message that joins the running turn does not hide its end',async()=>{
  const c=computer(),a=agent(async()=>{}),feed=createFeed();let working=false;
  // OpenCode adds the message to the turn it is in: no second start is reported.
  a.server.say=async(id,text)=>{a.calls.push(['say',text]);if(!working){working=true;a.emit('session.execution.started');return}setTimeout(()=>a.emit('session.execution.succeeded'),60)};
  const job={v:1,prompt:'Task',models:['opencode/one','opencode/two'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:2,minutes:1};
  const result=await runJob({job,id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,quiet:1500,
    mail:async after=>working&&after<1?[{seq:1,op:'say',text:'Use tabs'}]:[]});
  assert.equal(result.status,'done');assert.deepEqual(result.tried,['opencode/one']);
});
test('ending the work is not reported as trouble',async()=>{
  const c=computer(),a=agent(async({emit})=>done(emit)),feed=createFeed();let end;
  const events=a.server.events;a.server.events=async function*(){const all=events();const over=new Promise((_,no)=>{end=no});for(;;)yield (await Promise.race([all.next(),over])).value};
  const seen=[];a.server.stop=()=>{end(new Error('This operation was aborted'))};
  const add=feed.add;feed.add=(k,...x)=>{seen.push(k);add(k,...x)};
  const job={v:1,prompt:'Task',models:['opencode/one'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:2,minutes:1};
  const result=await runJob({job,id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,mail:async()=>[]});
  await new Promise(r=>setTimeout(r,20));
  assert.equal(result.status,'done');assert.ok(!seen.includes('trouble'));
});
test('a closed agent ends the run and says why',async()=>{
  const c=computer(),a=agent(async()=>{}),feed=createFeed();
  a.server.events=async function*(){yield {type:'server.connected',data:{}};throw new Error('terminated')};a.server.why=()=>'exit 134 out of memory';
  const job={v:1,prompt:'Task',models:['opencode/one'],setup:[],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:true,rounds:2,minutes:1};
  const result=await runJob({job,id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,mail:async()=>[]});
  assert.equal(result.status,'crashed');
  assert.match(feed.take(1e9).events.find(e=>e.k==='trouble').text,/exit 134 out of memory/);
});
test('a computer without an agent stays open for commands',async()=>{
  const r=await run({prompt:'',models:[],patch:false},()=>{},[{seq:1,op:'exec',text:'pwd'},{seq:2,op:'stop',text:''}]);
  assert.equal(r.result.status,'stopped');assert.equal(r.events.filter(e=>e.k==='exec').length,1);assert.equal(r.calls.length,0);
});
test('a missing verdict is asked for, and a question ends the run',async()=>{
  const r=await run({patch:false,outputs:['verdict.json']},({n,emit,text})=>{
    if(n===1){assert.match(text,/verdict\.json/);writeFileSync(join(here.out,'verdict.json'),'{"ok":true}')}
    done(emit);
  });
  assert.equal(r.result.status,'done');assert.equal(r.result.files['verdict.json'],'{"ok":true}');
  const never=await run({patch:false,outputs:['verdict.json']},({emit})=>done(emit));
  assert.equal(never.result.status,'missing_output');
  const q=await run({patch:false},({emit})=>{writeFileSync(join(here.out,'question.md'),'Which one?');done(emit)});
  assert.equal(q.result.status,'question');assert.equal(q.result.files['question.md'],'Which one?');
});
test('a message sent during preparation arrives once, and nobody listens twice afterwards',async()=>{
  let readers=0,most=0;
  const c=computer(),a=agent(({emit})=>setTimeout(()=>done(emit),120)),feed=createFeed();
  const result=await runJob({job:{v:1,prompt:'Task',models:['opencode/one'],setup:[{name:'slow',run:'sleep 0.3',minutes:1}],checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:false,rounds:0,minutes:1},
    id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,start:async()=>a.server,tick:15,
    mail:async after=>{readers++;most=Math.max(most,readers);await new Promise(r=>setTimeout(r,25));readers--;return after?[]:[{seq:1,op:'say',text:'early word'}]}});
  assert.equal(result.status,'done');assert.equal(most,1);
  assert.equal(a.calls.filter(x=>x[0]==='say'&&x[1].includes('early word')).length,1);
});
test('failed preparation is told to the agent instead of ending the work',async()=>{
  const r=await run({patch:false,setup:[{name:'broken',run:'echo no such package; exit 4',minutes:1}]},({n,emit,text})=>{if(n===0)assert.match(text,/"broken" \(exit 4\)[\s\S]*no such package/);done(emit)});
  assert.equal(r.result.status,'done');assert.equal(r.result.setup[0].code,4);
});
test('helpers are shown but do not end the turn, and requests are allowed',async()=>{
  const r=await run({patch:false},({emit})=>{
    emit('session.created',{sessionID:'s2',parentID:'s1'});emit('session.text.ended',{sessionID:'s2',text:'helper says'});
    emit('session.execution.succeeded',{sessionID:'s2'});emit('permission.asked',{id:'p1'});
    emit('session.tool.input.started',{id:'t1',name:'shell'});emit('session.tool.called',{id:'t1',input:{command:'ls -la'}});
    emit('session.tool.success',{id:'t1',content:[{type:'text',text:'files'}],metadata:{exit:0}});
    setTimeout(()=>done(emit),60);
  });
  assert.equal(r.result.summary,'All done.');assert.deepEqual(r.calls.filter(c=>c[0]==='allow'),[['allow','p1']]);
  assert.equal(r.events.find(e=>e.k==='tool').title,'ls -la');assert.equal(r.events.find(e=>e.k==='tool_end').ok,true);
  assert.equal(r.events.find(e=>e.k==='say'&&e.helper).text,'helper says');
});
test('a program left running does not hold the script, and a slow script is stopped',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'oc-sh-'));
  const r=await runShell('sleep 30 & echo started',{cwd:dir,env:process.env,timeoutMs:10000});
  assert.equal(r.code,0);assert.ok(r.ms<5000);assert.match(r.tail,/started/);
  const slow=await runShell('sleep 30',{cwd:dir,env:process.env,timeoutMs:300});
  assert.equal(slow.code,124);assert.equal(slow.timedOut,true);
});
/** Stands in for OpenCode while the models are asked: `answers` says what each one does. */
function asked(answers){
  const queue=[],calls=[];let wake=()=>{};
  const emit=(sessionID,type,data={})=>{queue.push({type,data:{sessionID,...data}});wake()};
  return {calls,start:async()=>({
    async *events(){for(;;){while(queue.length)yield queue.shift();await new Promise(r=>{wake=r})}},
    create:async m=>{calls.push(m);return 's-'+m},stop(){calls.push('stop')},interrupt:async()=>{calls.push('interrupt')},
    say:async id=>{const a=answers[id.slice(2)];if(a==='ok')emit(id,'session.execution.succeeded');else if(a==='retry')emit(id,'session.retry.scheduled',{attempt:2,at:0,error:{type:'provider.rate-limit'}});else if(a)emit(id,'session.execution.failed',{error:{type:a}})}
  })};
}
const ask=(answers,extra={})=>{const a=asked(answers);return probeModels({models:Object.keys(answers),start:a.start,tick:5,each:60,...extra}).then(found=>({found,calls:a.calls}))};
test('models are asked one after the other until one answers',async()=>{
  const r=await ask({a:'provider.free-limit',b:'retry',c:'ok',d:'ok'});
  assert.deepEqual(r.found,{model:'c',refused:['a','b']});assert.deepEqual(r.calls,['a','b','c','stop']);
  assert.deepEqual(inOrder(['a','b','c','d'],r.found),['c','d','a','b']);
  // Silence and unknown trouble are no refusal.
  const open=await ask({a:'provider.quota',b:'',c:'provider.auth'});assert.deepEqual(open.found,{refused:['a']});assert.ok(open.calls.includes('interrupt'));
});
test('nothing is prepared when every model refuses, and who answered works first',async()=>{
  const setup=[{name:'tool',run:'echo x > "$OC_STATE/prepared"',minutes:1}],start=()=>{throw new Error('must not start')};
  const go=(probe,script=({emit})=>done(emit),startWith)=>{
    const c=computer(),a=agent(script),feed=createFeed();
    const job={v:1,prompt:'Task',models:['opencode/one','opencode/two'],setup,checks:[],skills:[],plugins:[],mcp:{},config:{},outputs:[],patch:true,rounds:2,minutes:1};
    return runJob({job,id:{run:'1',repo:'me/w',sha:'a'.repeat(40),key:'k',target:'x/y',targetSha:c.sha},dirs:c.dirs,env:{...process.env},feed,probe,start:startWith??(async()=>a.server),tick:15,mail:async()=>[]})
      .then(result=>({result,calls:a.calls,prepared:existsSync(join(c.dirs.state,'prepared'))}));
  };
  const none=await go(async({models})=>({refused:models}),undefined,start);
  assert.equal(none.result.status,'model_limit');assert.deepEqual(none.result.tried,['opencode/one','opencode/two']);assert.equal(none.prepared,false);assert.equal(none.result.diff,'');assert.equal(typeof none.result.minutes,'number');
  const second=await go(async()=>({model:'opencode/two',refused:['opencode/one']}));
  assert.equal(second.result.status,'done');assert.equal(second.prepared,true);assert.deepEqual(second.calls[0],['create','opencode/two']);
  // Asking is a help, not a condition.
  const broken=await go(async()=>{throw new Error('no')});assert.equal(broken.result.status,'done');assert.deepEqual(broken.calls[0],['create','opencode/one']);
});
test('a lesson for later work is brought back',async()=>{
  const r=await run({patch:false},({emit})=>{writeFileSync(join(here.out,'lesson.md'),'Build dist again.');done(emit)});
  assert.equal(r.result.files['lesson.md'],'Build dist again.');
});
