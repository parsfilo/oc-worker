// Only an action may upload while the job is still running, which is what makes the live view possible.
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DefaultArtifactClient} from '@actions/artifact';
import {identity,limits,unpackJob} from '../../../src/agent/job.mjs';
import {createFeed} from '../../../src/agent/feed.mjs';
import {receiveKit,sealReport} from '../../../src/agent/kit.mjs';
import {openBox,openMail,prepareBranch,readBranch,readKit} from '../../../src/agent/mail.mjs';
import {createPace} from '../../../src/agent/pace.mjs';
import {cleanEnv} from '../../../src/agent/shell.mjs';
import {placeSkills} from '../../../src/agent/skills.mjs';
import {startOpenCode} from '../../../src/agent/opencode.mjs';
import {probeModels} from '../../../src/agent/probe.mjs';
import {runJob} from '../../../src/agent/run.mjs';

const id=identity(process.env),job=unpackJob(process.env.OC_JOB??'');
const base=process.env.OC_ROOT;
if(!base)throw new Error('OC_ROOT is missing');
// Created here and only for this user. A folder that already exists is not ours, so the run stops.
mkdirSync(base,{mode:0o700});
const dirs={root:base,out:join(base,'out'),state:join(base,'state'),target:process.env.OC_TARGET_DIR};
mkdirSync(dirs.state,{recursive:true});mkdirSync(dirs.out,{recursive:true});
const outbox=mkdtempSync(join(tmpdir(),'oc-frames-'));
const box=openBox(job.peer,id.repo+'#'+id.run);
const feed=createFeed();
const artifacts=new DefaultArtifactClient();
const deadline=Date.now()+(job.minutes+4)*60000;
const pace=createPace({deadline,frames:limits.frames});
let number=0,finished=false,lastPhase='start';

async function put(name,files,days){
  const dir=join(outbox,name);mkdirSync(dir,{recursive:true});
  // Skills that are not public may show up in what the agent does, so such a run reports to the sender only.
  const paths=Object.entries(job.kit?sealReport(box,files):files).map(([file,text])=>{const p=join(dir,file);writeFileSync(p,text);return p});
  try{
    for(let i=0;;i++)try{await artifacts.uploadArtifact(name,paths,dir,{retentionDays:days});return true}
    catch(e){if(i>=3){console.log('Upload failed: '+String(e?.message).slice(0,200));return false}await delay(2000*(i+1))}
  }finally{rmSync(dir,{recursive:true,force:true})}
}
async function send(){
  const frame=feed.take();
  for(const e of frame.events)if(e.k==='phase')lastPhase=e.phase;
  const n=++number;
  pace.sent(Date.now());
  if(!await put('agent-'+id.run+'-'+n,{'frame.json':JSON.stringify({v:1,run:id.run,key:id.key,n,peer:box.peer,phase:lastPhase,at:Date.now(),...frame})},1))feed.restore(frame);
}
const mailDir=join(outbox,'mail');await prepareBranch(mailDir);
let looked=0,packet=null;
async function mail(after){
  if(Date.now()-looked<4000)return [];
  looked=Date.now();
  packet=await readBranch(mailDir,id.repo,id.run)??packet;
  return packet?openMail(box.key,box.scope,packet,after):[];
}
feed.add('phase',{phase:'start',minutes:job.minutes},true);
const reporting=(async()=>{
  await send();
  while(!finished){await delay(1000);if(feed.pending&&pace.due(Date.now(),feed.urgent))await send()}
})();
const env=cleanEnv(process.env);
const skillDirs=await placeSkills(job.skills,dirs.state,(name,ok)=>feed.add('skill',{name,ok}));
// The kit arrives while the computer is being prepared. The agent starts without it when it never comes.
async function fetchKit(){
  const own=join(outbox,'kit');await prepareBranch(own);
  const at=await receiveKit({kit:job.kit,box,dir:join(dirs.state,'kit'),read:()=>readKit(own,id.repo,id.run)}).catch(()=>null);
  feed.add('skill',{name:job.kit.name,ok:!!at},true);
  return at?[at]:[];
}
const kitDirs=job.kit?fetchKit():Promise.resolve([]);
// Asked away from the project and without its tools, so that nothing but the model is waited for.
const probe=({env,...x})=>probeModels({...x,start:()=>startOpenCode({...job,mcp:{},plugins:[],config:{}},{cwd:dirs.state,env,skillDirs:[]})});
const result=await runJob({job,id,dirs,env,mail,feed,probe,start:async({env})=>startOpenCode(job,{cwd:dirs.target,env,skillDirs:[...skillDirs,...await kitDirs]})});
finished=true;await reporting;
while(feed.pending&&number<limits.frames+20)await send();
const saved=await put('agent-result-'+id.run,{'result.json':JSON.stringify({...result,frames:number}),'patch.diff':result.diff},7);
console.log('Finished: '+result.status+' after '+result.minutes+' min, '+number+' reports.');
process.exit(saved?0:1);
