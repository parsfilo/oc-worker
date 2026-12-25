import {existsSync,mkdirSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {clean} from './feed.mjs';
import {readEnvFile,runShell} from './shell.mjs';
import {applyCarried,collectChange,untracked} from './change.mjs';
import {inOrder,modelTrouble,trouble} from './probe.mjs';

const seconds=1000,minute=60*seconds;
export const texts={
  checks:failed=>'These commands must succeed and do not yet. Find the cause, fix it, and run them again yourself before you finish.\n\n'+
    failed.map(f=>'$ '+f.run+'\nexit '+f.code+'\n'+clean(f.tail,3500,true)).join('\n\n'),
  outputs:missing=>'You have not written '+missing.join(' and ')+' yet. Write it now, exactly as the task describes, then finish.',
  empty:'You finished without changing any file. If the task really needs no change, write the reason to /tmp/oc/out/report.md. Otherwise do the work now.',
  switched:'The previous model stopped. Continue the same task from the current state of the files.',
  hurry:m=>'About '+m+' minutes are left on this computer. Bring the work to a sound state now: finish or undo half-done edits, write the files you were asked for, and stop. Do not start long commands.',
  conflict:'An earlier change was applied to a newer version of the project and left conflict markers. Resolve them first, keeping the intent of both sides.'
};
function describeTool(name,input){
  if(!input||typeof input!=='object')return '';
  const main=input.command??input.path??input.filePath??input.pattern??input.url??input.query??input.name??input.description??input.prompt;
  return clean(typeof main==='string'?main:JSON.stringify(input),240);
}
/**
 * Prepare the computer, run the agent, answer messages, prove the result.
 * `mail(after)` returns new messages. `feed` receives everything worth showing. `probe` asks which models answer from here.
 */
export async function runJob({job,id,dirs,env:base,mail,feed,start,probe,now=Date.now,tick=1500,quiet=5*minute,shell}){
  const begun=now(),deadline=begun+job.minutes*minute;
  const remaining=()=>Math.max(0,deadline-now());
  const envFile=join(dirs.state,'env');
  mkdirSync(dirs.out,{recursive:true});writeFileSync(envFile,'');
  const env=()=>readEnvFile(envFile,{...base,OC_ENV:envFile,OC_OUT:dirs.out,OC_STATE:dirs.state,OC_PROJECT:dirs.target});
  const result={v:1,run:id.run,repo:id.repo,sha:id.sha,key:id.key,target:id.target,targetSha:id.targetSha,status:'done',
    model:null,tried:[],checks:[],summary:'',files:{},patch:null,setup:[],usage:{input:0,output:0,steps:0}};
  let last=0,hurried=job.minutes<4?2:0,over=false,session,server;
  const control={stop:false,ready:false};
  const execs=new Set();
  const sh=(script,ms,extra={})=>runShell(script,{cwd:dirs.target,env:env(),timeoutMs:Math.max(1000,Math.min(ms,remaining())),...(shell?{shell}:{}),...extra});

  async function obey(rows){
    for(const m of rows){
      last=m.seq;
      if(m.op==='stop'){control.stop=true;feed.add('ack',{seq:m.seq,op:m.op,ok:true},true);continue}
      if(m.op==='exec'){
        feed.add('ack',{seq:m.seq,op:m.op,ok:true},true);
        const job=sh(m.text,(m.minutes??10)*minute).then(r=>feed.add('exec',{seq:m.seq,run:clean(m.text,600),code:r.code,ms:r.ms,out:clean(r.tail,6000,true)},true)).finally(()=>execs.delete(job));
        execs.add(job);continue;
      }
      let ok=false;
      if(session)try{await server.say(session,'Message from the manager:\n'+m.text);ok=true;state.said=now();state.wake()}catch{}
      else{waiting.push(m.text);ok=true}
      feed.add('ack',{seq:m.seq,op:m.op,ok,text:clean(m.text,600)},true);
    }
  }
  const waiting=[];
  // One reader at a time, so a message can never be acted on twice.
  let reading;
  const listen=()=>reading??=(async()=>{try{await obey(await mail(last))}catch{}finally{reading=undefined}})();

  // One place that knows whether the agent is busy, finished or in trouble.
  const state={end:null,trouble:null,seen:now(),tools:new Map(),armed:true,busy:false,said:0,
    // Nothing counts until the next turn starts. A message that joins a running turn starts none.
    wake(){this.end=null;this.trouble=null;this.armed=this.busy;this.seen=now()}};
  async function follow(){
    const known=new Set([session]);
    for await(const e of server.events()){
      const d=e.data??{};
      if(e.type==='permission.asked'){try{await server.allow(d.sessionID,d.id??d.requestID)}catch{}continue}
      // Helpers the agent started report under their own session.
      if(e.type==='session.created'&&known.has(d.parentID))known.add(d.sessionID);
      if(!known.has(d.sessionID))continue;
      state.seen=now();
      const helper=d.sessionID!==session;
      if(e.type==='session.tool.input.started')state.tools.set(d.id,{name:clean(d.name,60),at:now()});
      else if(e.type==='session.tool.called'){
        const t=state.tools.get(d.id)??{name:'tool',at:now()};
        t.title=describeTool(t.name,d.input);state.tools.set(d.id,t);
        feed.add('tool',{id:clean(d.id,60).slice(-12),tool:t.name,title:t.title,...(helper?{helper:true}:{})});
      }else if(e.type==='session.tool.success'||e.type==='session.tool.failed'){
        const t=state.tools.get(d.id);state.tools.delete(d.id);
        const out=Array.isArray(d.content)?d.content.map(c=>c?.text??'').join('\n'):d.error?.message??'';
        const code=d.metadata?.exit;
        feed.add('tool_end',{id:clean(d.id,60).slice(-12),ok:e.type.endsWith('success')&&!(code>0),ms:t?now()-t.at:0,...(Number.isInteger(code)?{code}:{}),out:clean(out,700,true)});
      }else if(e.type==='session.text.ended'){
        if(d.text?.trim()){if(!helper)result.summary=clean(d.text,8000);feed.add('say',{text:clean(d.text,2500),...(helper?{helper:true}:{})})}
      }else if(e.type==='session.reasoning.ended'){
        if(d.text?.trim())feed.add('think',{text:clean(d.text,500)});
      }else if(e.type==='session.step.ended'){
        result.usage.input+=(d.tokens?.input??0)+(d.tokens?.cache?.read??0);result.usage.output+=d.tokens?.output??0;result.usage.steps++;
      }
      if(helper)continue;
      if(e.type.startsWith('session.execution.'))state.busy=e.type.endsWith('.started');
      if(e.type==='session.execution.started'){state.armed=true;state.end=null}
      else if(!state.armed)continue;
      else if(e.type==='session.execution.succeeded')state.end='ok';
      else if(e.type==='session.execution.failed'){state.end='failed';state.trouble=d.error?.type??'unknown';feed.add('trouble',{text:clean(state.trouble+': '+(d.error?.message??''),300)},true)}
      else if(e.type==='session.execution.interrupted')state.end??='interrupted';
      else if(e.type==='session.retry.scheduled'&&modelTrouble.test(d.error?.type??'')&&(d.attempt>=4||d.at-now()>20*seconds)){
        state.trouble=d.error.type;feed.add('trouble',{text:clean(d.error.type,100)},true);
      }
    }
  }
  let models=[...job.models];
  async function choose(){
    const model=models.shift();
    if(!model)return false;
    result.model=model;result.tried.push(model);
    const effort=await server.effort(model,job.effort).catch(()=>undefined);
    feed.add('model',{model,...(effort?{effort}:{})},true);
    if(session)await server.use(session,model,effort);
    else session=await server.create(model,effort);
    return true;
  }
  async function change(why){
    feed.add('trouble',{text:why},true);
    if(!state.end)try{await server.interrupt(session)}catch{}
    if(!await choose())return false;
    state.wake();await server.say(session,texts.switched);return true;
  }
  /** Wait for the agent to finish its turn. Returns why it stopped. */
  async function turn(){
    for(;;){
      await listen();
      if(control.stop)return 'stopped';
      if(!remaining())return 'timeout';
      // Told once in good time. If a command still holds the agent up near the end, it is cut short so the work is not lost.
      const late=remaining()<Math.max(3*minute,job.minutes*minute*0.12),final=remaining()<2.5*minute&&state.tools.size>0;
      if(!state.end&&(hurried<1&&late||hurried<2&&final))try{
        const cut=final;hurried=cut?2:1;
        if(cut){await server.interrupt(session);state.tools.clear();state.wake()}
        await server.say(session,texts.hurry(Math.max(1,Math.round(remaining()/minute))));
      }catch{}
      if(state.end==='closed')return 'crashed';
      // A message sent just as the turn ended begins another one in a moment.
      if(state.end==='ok'&&now()-state.said>2*tick)return 'ok';
      const oldest=Math.min(...[...state.tools.values()].map(t=>t.at),Infinity);
      const silent=now()-state.seen>quiet&&(oldest===Infinity||now()-oldest>20*minute);
      if(state.trouble||state.end==='failed'||silent){
        if(!await change(silent?'silent':state.trouble??'failed'))return 'model_limit';
      }
      if(state.end==='interrupted'&&!state.trouble){state.end=null}
      await delay(tick);
    }
  }
  let left=[];
  const outputs=()=>job.outputs.filter(f=>!existsSync(join(dirs.out,f)));
  const asked=()=>existsSync(join(dirs.out,'question.md'));
  const changed=()=>{try{const c=collectChange(dirs.target,id.targetSha,left);return c.patch||c.skipped.length?c:null}catch{return null}};

  /** Prepare and work. Returning early leaves what was reached so far. */
  async function work(){
    // 1. The computer, unless nobody would work on it.
    if(probe&&job.prompt&&job.setup.length){
      feed.add('phase',{phase:'setup',name:'models'},true);
      const found=await probe({models,env:env(),stopped:()=>control.stop||!remaining(),beat:listen}).catch(()=>undefined);
      if(control.stop){result.status='stopped';return}
      if(found&&found.refused.length===models.length){
        result.status='model_limit';result.tried=[...found.refused];result.model=found.refused.at(-1);
        feed.add('trouble',{text:trouble(found.refused)},true);return;
      }
      if(found)models=inOrder(models,found);
    }
    for(const s of job.setup){
      feed.add('phase',{phase:'setup',name:s.name},true);
      let shown=0,pending='';control.ready=false;
      const r=await Promise.race([sh(s.run,s.minutes*minute,{strict:['-eo','pipefail'],onText(t){
        pending+=t;
        if(now()-shown>8*seconds&&now()-begun>5*seconds){shown=now();feed.add('log',{name:s.name,text:clean(pending,500,true)});pending=''}
      }}),(async()=>{
        while(!control.stop&&!control.ready&&remaining()){await listen();await delay(Math.min(2000,tick*2))}
        return {code:130,tail:'stopped',ms:0};
      })()]);
      control.ready=true;
      result.setup.push({name:s.name,code:r.code,ms:r.ms});
      feed.add('setup',{name:s.name,code:r.code,ms:r.ms,out:clean(r.tail.trimEnd(),r.code?3000:300,true)},true);
      if(r.code){
        if(control.stop){result.status='stopped';return}
        // The agent can often finish what a script could not, and it knows what is missing.
        waiting.push('Preparing this computer failed at "'+s.name+'" (exit '+r.code+'). Fix it if the task needs it. Last output:\n'+clean(r.tail,2500,true));
      }
    }
    try{left=untracked(dirs.target)}catch{}
    if(job.carry){
      const fits=applyCarried(dirs.target,job.carry,dirs.state);
      feed.add('phase',{phase:'carried',fits},true);
      if(fits==='no')waiting.push('An earlier unfinished change exists but no longer fits this version. It is in '+join(dirs.state,'carried.diff')+'. Use it as a reference.');
      else if(fits==='conflict')waiting.push(texts.conflict);
    }
    // 2. The agent, or an open computer the manager drives.
    if(!job.prompt){
      feed.add('phase',{phase:'open'},true);
      while(!control.stop&&remaining()){await listen();await delay(tick)}
      await Promise.allSettled([...execs]);
      result.status=control.stop?'stopped':'timeout';
    }else{
      feed.add('phase',{phase:'agent'},true);
      server=await start({env:env()});
      if(!await choose())throw new Error('No model');
      void follow().then(()=>undefined,e=>e?.message??'unknown').then(why=>{
        if(over)return;
        state.end??='closed';
        if(why||state.end==='closed')feed.add('trouble',{text:clean('OpenCode closed: '+(server.why?.()||why||'its event stream ended'),600)},true);
        if(why)state.end='closed';
      });
      state.wake();
      await server.say(session,[job.prompt,...waiting.splice(0)].join('\n\n'));
      let rounds=job.rounds,reminded=0;
      for(;;){
        const why=await turn();
        if(asked()){result.status='question';break}
        if(why!=='ok'){result.status=why;break}
        const missing=outputs();
        if(missing.length){
          if(reminded++>=2){result.status='missing_output';break}
          state.wake();await server.say(session,texts.outputs(missing.map(f=>join(dirs.out,f))));continue;
        }
        if(job.patch&&!changed()&&!existsSync(join(dirs.out,'report.md'))&&reminded<1){
          reminded++;state.wake();await server.say(session,texts.empty);continue;
        }
        if(!job.checks.length)break;
        feed.add('phase',{phase:'checks'},true);
        result.checks=[];
        for(const run of job.checks){
          const r=await sh(run,30*minute,{strict:['-o','pipefail']});
          result.checks.push({run,code:r.code,ms:r.ms,tail:clean(r.tail,4000,true)});
          feed.add('check',{run:clean(run,300),code:r.code,ms:r.ms,...(r.code?{out:clean(r.tail,2500,true)}:{})},true);
          await listen();
        }
        const failed=result.checks.filter(c=>c.code);
        if(!failed.length)break;
        if(control.stop||!remaining()){result.status=control.stop?'stopped':'timeout';break}
        if(rounds--<=0){result.status='checks_failed';break}
        feed.add('phase',{phase:'agent'},true);
        state.wake();await server.say(session,texts.checks(failed));
      }
    }
  }
  try{await work()}catch(e){
    result.status='error';result.error=clean(e?.message,500);feed.add('trouble',{text:result.error},true);
  }finally{
    try{if(session&&!state.end)await server.interrupt(session)}catch{}
    over=true;server?.stop();
  }
  // 3. What is left behind.
  await Promise.race([Promise.allSettled([...execs]),delay(5000)]);
  for(const f of ['report.md','verdict.json','cards.json','question.md','setup.sh','lesson.md']){
    const p=join(dirs.out,f);
    if(existsSync(p)&&statSync(p).size<=400000)result.files[f]=clean(readFileSync(p,'utf8'),60000);
  }
  let patch='';
  if(job.patch)try{
    const c=collectChange(dirs.target,id.targetSha,left);
    patch=c.patch;result.patch={sha256:c.sha256,bytes:Buffer.byteLength(patch),skipped:c.skipped};
  }catch(e){result.patch=null;result.error=clean('Change could not be collected: '+e?.message,500)}
  result.minutes=Math.round((now()-begun)/6000)/10;
  feed.add('phase',{phase:'end',status:result.status},true);
  return Object.defineProperty(result,'diff',{value:patch,enumerable:false});
}
