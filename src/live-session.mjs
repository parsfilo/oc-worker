// Public, one-run control. The model receives no runner credentials, command key or Git access.
import {bundlePaths,bundlePatch,snapshot,testPatch,sourcePath,sourceText,sourcePatch} from './live-test.mjs';
import {generateKeyPairSync,createPublicKey,diffieHellman,hkdfSync,createDecipheriv,randomBytes,randomInt} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtempSync,writeFileSync,renameSync,mkdirSync,cpSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';

function requireValue(v){if(!v)throw Error('Invalid live session')}
export function liveEnvelope(text){
  const bundle=/^oc-live-v1:bundle:([a-zA-Z0-9_-]{43}):(.+)$/.exec(text);
  if(bundle){
    bundlePaths(bundle[2]);
    return {mode:'bundle',peer:bundle[1],path:bundle[2]};
  }
  const m=/^oc-live-v1:(offline|review|test|edit):([a-zA-Z0-9_-]{43})(?::(test\/[a-zA-Z0-9_-]{1,80}\.test\.mjs|src\/[a-zA-Z0-9_-]{1,80}\.mjs))?$/.exec(text);
  requireValue(m&&m[0]===text&&(m[1]==='edit'?sourcePath.test(m[3]):m[1]==='test'?m[3]?.startsWith('test/'):!m[3]));
  return {mode:m[1],peer:m[2],path:m[3]};
}
export function derive(privateKey,peer,scope){
  const publicKey=createPublicKey({key:{kty:'OKP',crv:'X25519',x:peer},format:'jwk'});
  const material=diffieHellman({privateKey,publicKey});
  return hkdfSync('sha256',material,Buffer.from(scope),Buffer.from('oc-live-v1'),32);
}
export function decode(packet,key,scope,previous){
  requireValue(/^oc-live-v1 [a-zA-Z0-9_-]{48,61000}$/.test(packet));
  const bytes=Buffer.from(packet.slice(11),'base64url');
  const d=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  d.setAAD(Buffer.from(scope));d.setAuthTag(bytes.subarray(-16));
  const commands=JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]));
  requireValue(Array.isArray(commands)&&commands.length<=16&&commands.length>=previous.length);
  for(const [i,c] of commands.entries()){
    requireValue(c.seq===i+1&&['queue','steer','interrupt','resume','stop'].includes(c.op));
    requireValue(typeof c.message==='string'&&c.message.length<=600&&
      Boolean(c.message.trim())===['queue','steer','resume'].includes(c.op));
    if(i<previous.length)requireValue(JSON.stringify(previous[i])===JSON.stringify(c));
  }
  return commands;
}
export function readMail(repo,run){
  // Read a commit message only. No worktree updates, hooks or execution of repository data.
  const ref='refs/heads/oc-live/'+run;
  const git=args=>execFileSync('/usr/bin/git',args,{timeout:9000,encoding:'utf8',maxBuffer:100000,
    stdio:['ignore','pipe','ignore'],env:{PATH:'/usr/bin:/bin',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',HOME:'/nonexistent'}});
  try{
    git(['fetch','--quiet','--no-tags','--depth=1','--no-recurse-submodules','https://github.com/'+repo+'.git',ref]);
    return git(['show','-s','--format=%B','FETCH_HEAD']).trim();
  }catch{return null}
}
const accepted=/^session\.(?:inbox\.(?:enqueued|delivered|cancelled)|execution\.(?:started|failed|interrupted|succeeded)|step\.(?:started|ended|failed)|text\.started|skill\.activated)$/;
export async function manage(task,model,env=process.env,read=readMail){
  const {mode,peer,path}=liveEnvelope(task.prompt);
  const run=env.GITHUB_RUN_ID,repo=task.repository;
  requireValue(env.GITHUB_RUN_ATTEMPT==='1'&&/^\d{1,16}$/.test(run)&&env.GITHUB_REF==='refs/heads/main'&&
    repo===env.GITHUB_REPOSITORY&&task.sha===env.GITHUB_SHA&&task.profile==='developer'&&!task.qualityEnvelope);
  const scope=[repo,task.sha,run,'1'].join(':');
  const keys=generateKeyPairSync('x25519'),key=derive(keys.privateKey,peer,scope);
  const state={version:1,runId:run,attempt:1,headSha:task.sha,repo,mode,model,peer:keys.publicKey.export({format:'jwk'}).x,
    events:[],ack:0,ready:false,ended:false};
  const record=event=>{
    requireValue(state.events.length<300);
    state.events.push({event,at:Date.now(),ack:state.ack});
    writeFileSync('output/live.tmp',JSON.stringify(state),{mode:0o600});
    renameSync('output/live.tmp','output/live.json');
  };
  const home=mkdtempSync(join(tmpdir(),'oc-live-')),cwd=join(home,'work');
  mkdirSync(cwd);mkdirSync(join(home,'.config','opencode'),{recursive:true});
  // Copy only public application source. Never copy .git, workflow data, instruction files or settings.
  for(const dir of ['src','test'])cpSync('target/'+dir,join(cwd,dir),{recursive:true,filter:p=>!p.includes('.opencode')});
  const before=path?snapshot(cwd):null;
  const paths=mode==='bundle'?bundlePaths(path):path?[path]:[];
  const originals=mode==='bundle'?paths.map(p=>{
    if(sourcePath.test(p))return sourceText(cwd,p);
    requireValue(!before.has(p));return null;
  }):null;
  const original=mode==='edit'?sourceText(cwd,path):null;
  if(path)requireValue(model&&before.has('test')&&(original?before.has(path):!before.has(path)));
  const config={permission:{'*':'deny',read:'allow',glob:'allow',grep:'allow',external_directory:'deny'},
    autoupdate:false,share:'disabled',...(model?{enabled_providers:['opencode'],model,small_model:model}:{enabled_providers:[]})};
  if(path)config.permission.edit={'*':'deny',...Object.fromEntries(paths.flatMap(p=>[[p,'allow'],[join(cwd,p),'allow']]))};
  const file=join(home,'.config','opencode','opencode.json');
  writeFileSync(file,JSON.stringify(config));
  const port=randomInt(26000,44000),password=randomBytes(32).toString('hex');
  const headers={'Content-Type':'application/json',Authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')};
  const url='http://127.0.0.1:'+port+'/api/';
  const binaries=dirname(process.execPath);
  const child=spawn(join(binaries,'opencode'),['serve','--hostname','127.0.0.1','--port',String(port)],{cwd,stdio:'ignore',
    env:{HOME:home,PATH:binaries+':/usr/bin:/bin',OPENCODE_CONFIG:file,OPENCODE_SERVER_PASSWORD:password}});
  let id,failed=false,paused=false,stopped=false,commands=[],invoked=false;
  child.on('error',()=>{failed=true});
  const post=async(path,body)=>{
    const r=await fetch(url+path,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
    requireValue(r.ok);return r.json();
  };
  async function follow(res){
    for await(const line of createInterface({input:Readable.fromWeb(res.body)})){
      if(!line.startsWith('data: '))continue;
      const {type,data}=JSON.parse(line.slice(6));
      if(!id||data?.sessionID!==id||!accepted.test(type))continue;
      record(type);
      if(type==='session.execution.failed'){
        if(data.error?.status===429||data.error?.type==='provider.quota')record('provider.quota');
        failed=true;
      }
      if(type==='session.execution.interrupted')paused=true;
      if(type==='session.execution.started')paused=false;
    }
    failed=true;
  }
  try{
    let events;
    for(let n=0;n<70&&!events&&!failed;n++){
      try{
        const res=await fetch(url+'event',{headers});
        if(res.ok){events=res;break}
        await res.body?.cancel();
      }catch{}
      await delay(250);
    }
    requireValue(events);
    void follow(events).catch(()=>{failed=true});
    id=(await post('session',{title:'Public review'})).data.id;
    requireValue(/^ses_[a-zA-Z0-9]+$/.test(id));
    state.ready=true;record('ready');
    const end=Date.now()+185000;
    while(!failed&&!stopped&&Date.now()<end){
      const packet=read(repo,run);
      if(packet){
        const next=decode(packet,key,scope,commands);
        for(const c of next.slice(commands.length)){
          if(failed||stopped)break;
          let result=c.op;
          if(c.op==='stop')stopped=true;
          else if(c.op==='interrupt'){
            const reply=await post('session/'+id+'/interrupt?resume=false',{});
            requireValue(typeof reply.interrupted==='boolean');
            result=reply.interrupted?'interrupted':'idle';paused=reply.interrupted;
          }else if(c.op!=='queue'&&(!model||(c.op==='resume')!==paused))result='rejected';
          else{
            const resume=c.op!=='queue';
            if(resume)invoked=true;
            const reply=await post('session/'+id+'/prompt',{text:originals?'Change all and only these files (existing source or new tests): '+path+'. '+c.message:original?'Edit only the existing file '+path+'. '+c.message:path?'Write only '+path+' as a new test. '+c.message:c.message,delivery:resume?'steer':'queue',resume});
            requireValue(reply.data.sessionID===id);
            if(resume)paused=false;
          }
          commands.push(c);state.ack=c.seq;record('ack.'+result);
        }
      }
      if(!stopped&&!failed)await delay(4500);
    }
    state.ended=true;record(failed?'failed':stopped?'stopped':'expired');
    let proposal={patchAvailable:false};
    if(path&&stopped&&!failed&&invoked){
      const last=state.events.findLast(e=>e.event.startsWith('session.execution.'));
      if(last?.event==='session.execution.succeeded'&&last.ack===state.ack-1){
        try{
          const {patch,patchSha256}=originals?bundlePatch(cwd,before,paths,originals):original?sourcePatch(cwd,before,path,original):testPatch(cwd,before,path);
          writeFileSync('output/patch.diff',patch,{flag:'wx',mode:0o600});
          proposal={patchAvailable:true,patchSha256,path,validation:'not_run'};
        }catch{proposal.reason='test_output_rejected'}
      }
    }
    return {version:1,mode:'live',profile:'developer',repository:repo,sha:task.sha,model,modelExecuted:invoked,
      status:failed?'failed':stopped?'stopped':'expired',live:state,...proposal};
  }finally{
    child.kill('SIGKILL');rmSync(home,{recursive:true,force:true});
  }
}
