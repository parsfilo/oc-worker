import {spawn} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';

// Nothing the agent starts may see the runner's own channel to GitHub, OIDC, or the control plane.
const withheld=/^(?:ACTIONS_|INPUT_|OC_|GITHUB_|DOPPLER_|RUNNER_TRACKING_ID$|NODE_OPTIONS$|GIT_ASKPASS$)/;

function defaultBash(){
  if(process.platform!=='win32')return '/usr/bin/bash';
  for(const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe','C:\\Program Files\\Git\\usr\\bin\\bash.exe']){
    if(existsSync(candidate))return candidate;
  }
  return 'bash';
}

export function cleanEnv(env){
  return {...Object.fromEntries(Object.entries(env).filter(([k,v])=>v!==undefined&&!withheld.test(k))),CI:'true'};
}
/** KEY=VALUE lines a setup script left for everything that follows. PATH entries are added in front. */
export function readEnvFile(file,base){
  let body='';
  try{body=readFileSync(file,'utf8')}catch{return base}
  const env={...base};
  for(const line of body.split('\n')){
    const m=/^([A-Za-z_][A-Za-z0-9_]{0,99})=(.*)$/.exec(line.replace(/\r$/,''));
    if(!m||withheld.test(m[1]))continue;
    env[m[1]]=m[1]==='PATH'?m[2]+':'+base.PATH:m[2];
  }
  return env;
}
/** Run one script. `strict` holds shell options: preparation stops at the first error, a live command behaves like a terminal. A program it leaves running (a display server, GUI app) keeps running after the script ends. */
export function runShell(script,{cwd,env,timeoutMs,onText=()=>{},shell=defaultBash(),keep=20000,strict=[],signal}){
  return new Promise(done=>{
    const started=Date.now();let tail='',ended=false,timedOut=false;
    if(signal?.aborted){done({code:130,tail:'',timedOut:false,ms:0});return;}
    const child=spawn(shell,[...strict,'-c',script],{cwd,env,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});
    const take=chunk=>{const s=chunk.toString();tail=(tail+s).slice(-keep);onText(s)};
    child.stdout.on('data',take);child.stderr.on('data',take);
    const kill=()=>{timedOut=true;try{process.kill(process.platform==='win32'?child.pid:-child.pid,'SIGKILL')}catch{}};
    const timer=setTimeout(kill,timeoutMs);
    const finish=code=>{
      if(ended)return;
      ended=true;clearTimeout(timer);signal?.removeEventListener('abort',kill);
      // `exit` can arrive before the last output. Background programs may hold the pipe open, so wait only a moment.
      setTimeout(()=>{child.stdout.destroy();child.stderr.destroy();done({code:timedOut?124:code??1,tail,timedOut,ms:Date.now()-started})},150);
    };
    child.on('error',e=>{tail+=String(e.message);finish(127)});
    child.on('exit',finish);
    signal?.addEventListener('abort',kill,{once:true});
    if(signal?.aborted)kill();
  });
}
