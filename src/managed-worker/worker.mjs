import {generateKeyPairSync,randomBytes,randomInt} from 'node:crypto';
import {spawn} from 'node:child_process';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {openManagedSession} from './session.mjs';
import {runManagedTask} from './run.mjs';

const repoPattern=/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const shaPattern=/^[a-f0-9]{40}$/;
const idPattern=/^\d{1,16}$/;
const peerPattern=/^[a-zA-Z0-9_-]{43}$/;

export async function workerManaged({peer,approved,model,target,output,env,protocol,verifyRuntime,followUp,nextModel,spawnServer=spawn}){
  const repo=env.GITHUB_REPOSITORY,headSha=env.GITHUB_SHA,runId=env.GITHUB_RUN_ID;
  if(env.GITHUB_ACTIONS!=='true'||env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_RUN_ATTEMPT!=='1'||
    !repoPattern.test(repo??'')||!shaPattern.test(headSha??'')||!idPattern.test(runId??'')||
    !peerPattern.test(peer)||!env.HOME||!/^opencode\/[a-z0-9._-]+$/.test(model))
    throw Error('Managed task identity could not be verified');
  const scope=[repo,headSha,runId,1].join(':');
  const keys=generateKeyPairSync('x25519');
  const key=protocol.derive(keys.privateKey,peer,scope);
  const proof={version:1,runId,headSha,repo,attempt:1,model,peer:keys.publicKey.export({format:'jwk'}).x,events:[]};
  const record=entry=>appendFileSync(join(output,'events.jsonl'),JSON.stringify({version:1,at:new Date().toISOString(),...entry})+'\n',{mode:0o600});
  let toolRows=0;
  const onTool=entry=>{if(toolRows++<1500)record({kind:'tool_use',...entry})};
  const publish=({event,ack})=>{
    // A long task keeps room for its command receipts and its end. Step markers stop counting first.
    if(proof.events.length>=240&&/^session\.(step|text)\./.test(event))return;
    if(proof.events.length>=300)throw Error('Managed event capacity exceeded');
    proof.events.push({event,ack,at:Date.now()});
    writeFileSync(join(output,'task-control.tmp'),JSON.stringify(proof),{mode:0o600});
    renameSync(join(output,'task-control.tmp'),join(output,'task-control.json'));
    const kind=event==='ready'?'session_start':event.startsWith('task.')?'session_end':
      event.endsWith('.started')?'step_start':event.startsWith('ack.')?'text':event.endsWith('.failed')?'error':'step_finish';
    record({kind,...(kind==='text'?{characters:0}:{})});
  };
  const port=randomInt(26000,44000),password=randomBytes(32).toString('hex');
  const headers={'Content-Type':'application/json',Authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')};
  const child=spawnServer('opencode',['serve','--hostname','127.0.0.1','--port',String(port)],{
    cwd:target,stdio:'ignore',env:{HOME:env.HOME,PATH:env.PATH,OPENCODE_SERVER_PASSWORD:password,
      OPENCODE_CONFIG_CONTENT:JSON.stringify({model,small_model:model,enabled_providers:['opencode'],autoupdate:false,share:'disabled'})}
  });
  let failed=false,connection;
  child.on('error',()=>{failed=true});
  let commands=[];
  try{
    connection=await openManagedSession({endpoint:'http://127.0.0.1:'+port+'/api/',headers,base:target});
    if(failed)throw Error('Managed OpenCode process failed');
    if(verifyRuntime)await verifyRuntime({url:'http://127.0.0.1:'+port,password});
    const readCommands=async()=>{
      const packet=protocol.readMail(repo,runId);
      if(!packet)return null;
      commands=protocol.decode(packet,key,scope,commands);
      return commands;
    };
    const outcome=await runManagedTask({...connection,readCommands,approved,publish,onTool,followUp,nextModel});
    return {status:outcome==='succeeded'?0:2,stdout:'',stderr:'',managedOutcome:outcome};
  }finally{
    connection?.close();
    child.kill('SIGKILL');
  }
}
