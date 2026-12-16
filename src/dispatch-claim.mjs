import {mkdirSync,lstatSync,writeFileSync,readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';

const reject=()=>{throw Error('Independent dispatch claim rejected');};
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const keyOk=x=>typeof x==='string'&&/^validate-[a-f0-9]{32}$/.test(x);
function privateDirectory(path){
 if(!isAbsolute(path)||resolve(path)!==path)reject();
 const p=lstatSync(path);
 if(!p.isDirectory()||p.isSymbolicLink())reject();
 if(process.platform!=='win32'){
  if((p.mode&0o077)!==0||(typeof process.getuid==='function'&&p.uid!==process.getuid()))reject();
 }
}
// Same-machine durable, atomic controller reservation. Unlike a transient
// in-memory Set, exclusive creation works across local worker processes.
// A crash in the submit window leaves this claim intact: an operator must
// verify the exact GitHub correlation key before considering a new key.
// This is NOT a distributed multi-host GitHub idempotency guarantee.
export function claimIndependentDispatch({
 key,planSha256,workflowSha,
 root=join(homedir(),'.oc-worker','independent-dispatch-claims')
}){
 if(!keyOk(key)||!digest(planSha256)||!sha(workflowSha)||
    typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root)reject();
 const parent=dirname(root);
 mkdirSync(parent,{recursive:true,mode:0o700});
 privateDirectory(parent);
 try{mkdirSync(root,{mode:0o700});}
 catch(e){if(e?.code!=='EEXIST')reject();}
 privateDirectory(root);
 const path=join(root,key+'.json');
 const data={version:1,state:'submission_may_have_occurred',
  key,planSha256,workflowSha,publishable:false};
 // wx guarantees exactly one creator even across simultaneous processes.
 // Never auto-delete or overwrite a potentially already-submitted key.
 writeFileSync(path,JSON.stringify(data)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink())reject();
 return {claimed:true,key,planSha256,publishable:false};
}
export function readIndependentDispatchClaim(root,key){
 if(!keyOk(key)||typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root)reject();
 privateDirectory(root);
 const path=join(root,key+'.json');
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size<1||stat.size>1024)reject();
 const data=JSON.parse(readFileSync(path,'utf8'));
 if(data?.version!==1||data.state!=='submission_may_have_occurred'||
    data.key!==key||!digest(data.planSha256)||!sha(data.workflowSha)||
    data.publishable!==false||Object.keys(data).length!==6)reject();
 return data;
}
