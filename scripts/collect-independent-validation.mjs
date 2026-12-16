import {spawnSync} from 'node:child_process';
import {lstatSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {collectIndependentEvidence} from '../src/validation-artifact.mjs';

// This controller-side CLI only reads trusted Github data and verifies a
// completed independent workflow. The bearer token is never passed into
// the target validation container or included in the return value.
const reject=()=>{throw Error('Independent validation collection rejected');};
const repo='parsfilo/oc-worker';
function callGh(args,maxBuffer=2097152,token=process.env.GH_TOKEN){
 if(typeof token!=='string'||token.length<10||token.length>4096)reject();
 const r=spawnSync('gh',args,{env:{...process.env,GH_TOKEN:token,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',
  GIT_TERMINAL_PROMPT:'0'},stdio:['ignore','pipe','pipe'],
  timeout:60000,maxBuffer,windowsHide:true});
 if(r.error||r.status!==0||!Buffer.isBuffer(r.stdout))reject();
 return r.stdout;
}
const json=b=>{
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));}catch{reject();}
};
const api=(endpoint,token)=>json(callGh(['api','--hostname','github.com',endpoint],2097152,token));
const details=(id,token)=>json(callGh(['run','view',String(id),'--repo','github.com/'+repo,
 '--json','databaseId,workflowName,event,headSha,displayTitle,status,conclusion,jobs,url,attempt'],2097152,token));
function readPlan(path){
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink()||st.size<1||st.size>32768)reject();
 return json(readFileSync(path));
}
export async function collectFromGitHub(planFile,id,{ghToken=process.env.GH_TOKEN}={}){
 if(typeof ghToken!=='string'||ghToken.length<10||ghToken.length>4096||!Number.isSafeInteger(id)||id<1)reject();
 const plan=readPlan(planFile);
 return collectIndependentEvidence(plan,id,{
  getRun:n=>details(n,ghToken),
  getMetadata:n=>api('repos/'+repo+'/actions/runs/'+n,ghToken),
  getListing:n=>api('repos/'+repo+'/actions/runs/'+n+'/artifacts?per_page=100',ghToken),
  getArchive:n=>callGh(['api','--hostname','github.com','repos/'+repo+'/actions/artifacts/'+n+'/zip'],1048576,ghToken)
 });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  if(process.argv.length!==4||!/^[1-9]\d{0,14}$/.test(process.argv[3]))reject();
  const result=await collectFromGitHub(process.argv[2],Number(process.argv[3]));
  process.stdout.write(JSON.stringify(result)+'\n');
 }catch{
  process.stderr.write('Independent validation collection rejected\n');
  process.exitCode=1;
 }
}
