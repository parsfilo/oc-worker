import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync,lstatSync,readdirSync,chmodSync,rmSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {prepareValidationPlan,readValidationContract} from './target-validation.mjs';

const fail=()=>{throw Error('Independent validation input rejected');};
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const digest=b=>createHash('sha256').update(b).digest('hex');
const maxBytes=64*1024*1024,maxFiles=5000;
const pathOk=p=>typeof p==='string'&&p.length<=240&&p.split('/').every(x=>
 /^(?:[A-Za-z0-9_.@+ -]+|\([A-Za-z0-9_-]+\)|\[[A-Za-z0-9_-]+\])$/.test(x)&&!['.','..','.git','node_modules'].includes(x.toLowerCase())&&
 !x.endsWith('.')&&!x.endsWith(' ')&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(x));
function localGit(root,args,{input,maxBuffer=4*1024*1024,timeout=15000,index}={}){
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)&&
  !/^(?:GH_TOKEN|GITHUB_TOKEN|DOPPLER_TOKEN|MULTICA_TOKEN)$/i.test(k)));
 Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',...(index?{GIT_INDEX_FILE:index}:{})});
 const r=spawnSync('git',['-C',root,'-c','core.fsmonitor=false',...args],
  {env,input,stdio:['pipe','pipe','pipe'],timeout,maxBuffer,windowsHide:true});
 if(r.error||r.status!==0||!Buffer.isBuffer(r.stdout))fail();
 return r.stdout;
}
const txt=(root,args,opts)=>localGit(root,args,opts).toString('utf8').trim();
function entries(root,tree){
 if(!sha(tree)||txt(root,['cat-file','-t',tree])!=='tree')fail();
 const rows=localGit(root,['ls-tree','-rz','--full-tree',tree],{maxBuffer:4*1024*1024}).toString('utf8').split('\0');
 if(rows.pop()!==''||!rows.length||rows.length>maxFiles)fail();
 const seen=new Set(),directories=new Map();
 const list=rows.map(row=>{
  const m=/^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
  if(!m||!pathOk(m[3])||seen.has(m[3].toLowerCase()))fail();
  seen.add(m[3].toLowerCase());
  const parts=m[3].split('/');
  for(let i=1;i<parts.length;i++){
   const path=parts.slice(0,i).join('/'),key=path.toLowerCase();
   if(directories.has(key)&&directories.get(key)!==path)fail();
   directories.set(key,path);
  }
  return {mode:m[1],id:m[2],path:m[3]};
 });
 if([...directories.keys()].some(p=>seen.has(p)))fail();
 return list;
}
// Rebuild the exact controller-approved tree from the original patch on an
// independent checkout. No checkout hooks, filters or target scripts run.
// The validator owns and removes its temporary index; callers cannot select it.
export function rebuildValidationTree({root,authorization,plan,patch}){
 const a=authorization;
 if(!Buffer.isBuffer(patch)||patch.length<1||patch.length>2097152||patch.includes(0)||
    !plan||digest(patch)!==plan.patchSha256)fail();
 const s=a?.scope;
 if(!s||!sha(s.headSha)||!sha(a.baseSha)||!sha(plan.tree))fail();
 const candidate={version:1,state:'pending_independent_validation',repository:s.repository,
  repositoryId:s.repositoryId,number:s.number,headSha:s.headSha,baseSha:a.baseSha,headBranch:a.headBranch,
  tree:plan.tree,patchSha256:plan.patchSha256,changedPaths:plan.changedPaths,validationPolicy:a.validationPolicy,
  runId:a.dispatch?.runId,publishable:false};
 const contract=readValidationContract({root,headSha:s.headSha,tree:txt(root,['rev-parse',s.headSha+'^{tree}']),
  filePaths:plan.contract?.files?.map(f=>f.path),minimumTests:plan.contract?.minimumTests,
  policy:a.validationPolicy,changedPaths:plan.changedPaths});
 const rebuilt=prepareValidationPlan({authorization:a,candidate,independentRun:plan.independentRun,contract});
 if(JSON.stringify(rebuilt)!==JSON.stringify(plan))fail();
 const temp=mkdtempSync(join(tmpdir(),'oc-validation-index-'));
 try{
  const index=join(temp,'index');
  const git=args=>txt(root,args,{index});
  if(git(['rev-parse','--verify',a.baseSha+'^{commit}'])!==a.baseSha)fail();
  git(['read-tree',s.headSha]);
  localGit(root,['apply','--cached','--check','--whitespace=error-all','-'],{index,input:patch});
  localGit(root,['apply','--cached','--whitespace=error-all','-'],{index,input:patch});
  const diff=localGit(root,['diff','--cached','--no-ext-diff','--no-textconv','--raw','--no-abbrev','-z','--no-renames',s.headSha,'--'],{index}).toString('utf8').split('\0');
  if(diff.pop()!==''||diff.length!==plan.changedPaths.length*2)fail();
  const actual=[];
  for(let i=0;i<diff.length;i+=2){
   if(!/^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/.test(diff[i])||
      !plan.changedPaths.includes(diff[i+1])||actual.includes(diff[i+1]))fail();
   actual.push(diff[i+1]);
  }
  if(git(['write-tree'])!==plan.tree)fail();
  const freshContract=readValidationContract({root,headSha:s.headSha,tree:plan.tree,
   filePaths:contract.files.map(f=>f.path),minimumTests:contract.minimumTests,policy:a.validationPolicy,changedPaths:actual});
  if(JSON.stringify(freshContract)!==JSON.stringify(contract))fail();
  return plan.tree;
 }finally{rmSync(temp,{recursive:true,force:true});}
}
// Raw blob materialization avoids checkout filters and export-ignore.
// Destination must be a new directory owned by the trusted runner.
// Reject links, submodules, ambiguous paths and oversized trees.
export function materializeValidationTree({root,tree,destination,policy}){
 if(policy!==undefined&&!['npm-ci-test','npm-ci-postgres16','pnpm-frozen-test','python-unittest'].includes(policy))fail();
 const list=entries(root,tree);
 const ids=[...new Set(list.map(e=>e.id))];
 const input=ids.join('\n')+'\n';
 const data=localGit(root,['cat-file','--batch'],{input,maxBuffer:maxBytes+ids.length*100,timeout:30000});
 const blobs=new Map();let offset=0,total=0;
 for(const id of ids){
  const end=data.indexOf(10,offset);
  if(end<0)fail();
  const h=data.subarray(offset,end).toString('ascii').split(' ');
  const n=Number(h[2]);
  if(h.length!==3||h[0]!==id||h[1]!=='blob'||!Number.isSafeInteger(n)||n<0||n>maxBytes||end+1+n>=data.length)fail();
  const b=data.subarray(end+1,end+1+n);
  if(data[end+1+n]!==10||createHash('sha1').update('blob '+n+'\0').update(b).digest('hex')!==id)fail();
  blobs.set(id,b);offset=end+2+n;
 }
 if(offset!==data.length)fail();
 for(const e of list){total+=blobs.get(e.id).length;if(total>maxBytes)fail();}
 const dest=resolve(destination);
 mkdirSync(dest,{mode:0o700});
 try{
  for(const e of list){
   const parts=e.path.split('/'),path=join(dest,...parts);
   mkdirSync(join(dest,...parts.slice(0,-1)),{recursive:true});
   if(process.platform!=='win32')for(let i=1;i<parts.length;i++)chmodSync(join(dest,...parts.slice(0,i)),0o755);
   writeFileSync(path,blobs.get(e.id),{flag:'wx',mode:e.mode==='100755'?0o755:0o644});
   if(process.platform!=='win32')chmodSync(path,e.mode==='100755'?0o755:0o644);
  }
  // Caller owns a private temporary parent. The mounted snapshot itself
  // must be traversable by the unprivileged container user. Only npm
  // and pnpm require a pre-created empty mountpoint; it is not a Git tree entry.
  const mountpoint=['npm-ci-test','npm-ci-postgres16','pnpm-frozen-test'].includes(policy)?'node_modules':null;
  if(mountpoint)mkdirSync(join(dest,mountpoint),{mode:0o755});
  if(process.platform!=='win32'){
   if(mountpoint)chmodSync(join(dest,mountpoint),0o755);
   chmodSync(dest,0o755);
  }
  return {tree,files:list.map(e=>({path:e.path,sha256:digest(blobs.get(e.id)),mode:e.mode})),bytes:total,mountpoint};
 }catch{rmSync(dest,{recursive:true,force:true});throw Error('Independent snapshot materialization failed');}
}
// Validate actual snapshot bytes, not only index/tree metadata.
export function observeValidationSnapshot(destination,snapshot,contract){
 const files=new Map(snapshot.files.map(f=>[f.path,f]));
 const seen=new Set();
 const root=lstatSync(destination);
 if(!root.isDirectory()||root.isSymbolicLink())fail();
 if(![null,'node_modules'].includes(snapshot.mountpoint))fail();
 if(snapshot.mountpoint){const p=join(destination,snapshot.mountpoint),st=lstatSync(p);
  if(!st.isDirectory()||st.isSymbolicLink()||readdirSync(p).length!==0)fail();}
 const expectedDirs=new Set(snapshot.files.flatMap(f=>f.path.split('/').slice(0,-1).map((_,i)=>f.path.split('/').slice(0,i+1).join('/'))));
 function visit(dir,prefix=''){
  for(const name of readdirSync(dir)){
   const path=prefix+name,full=join(dir,name),st=lstatSync(full);
   if(st.isSymbolicLink())fail();
   if(st.isDirectory()){if(path===snapshot.mountpoint)continue;if(!expectedDirs.has(path))fail();visit(full,path+'/');continue;}
   const expected=files.get(path);
   if(!st.isFile()||!expected||st.size>maxBytes||digest(readFileSync(full))!==expected.sha256||
      (process.platform!=='win32'&&Boolean(st.mode&0o111)!==(expected.mode==='100755')))fail();
   seen.add(path);
  }
 }
 visit(destination);
 if(seen.size!==files.size)fail();
 return {tree:snapshot.tree,files:contract.files.map(f=>({path:f.path,sha256:files.get(f.path)?.sha256}))};
}
