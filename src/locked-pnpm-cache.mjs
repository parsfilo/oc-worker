import {createHash} from 'node:crypto';
import {get} from 'node:https';
import {readFileSync,lstatSync,mkdtempSync,mkdirSync,chmodSync,writeFileSync,
 rmSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';

const fail=()=>{throw Error('Public pnpm cache preparation rejected');};
const sha256=b=>createHash('sha256').update(b).digest('hex');
const maxLock=4*1024*1024,maxPackages=4000,maxPnpmTarball=64*1024*1024,maxStoreBytes=400*1024*1024;
const resolutionLine=/^ {4}resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}$/;
const patchKey=/^(?:@[a-z0-9._-]{1,100}\/)?[a-z0-9._-]{1,100}@\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][A-Za-z0-9.+-]{1,60})?$/;
const patchPath=/^patches\/[A-Za-z0-9@._+-]{1,120}(?:\/[A-Za-z0-9@._+-]{1,120}){0,3}$/;
const maxPatches=50,maxPatchBytes=1048576,maxWorkspace=262144;
const pnpmPin=/^pnpm@(\d{1,3}\.\d{1,3}\.\d{1,3})\+sha512\.([a-f0-9]{128})$/;

// The package manager must be an exact release with its published SHA512, as
// Corepack records it. A bare version, a range or another tool is rejected.
export function parsePnpmPin(packageJsonBytes,expectedSha256){
 if(!Buffer.isBuffer(packageJsonBytes)||packageJsonBytes.length<2||packageJsonBytes.length>1048576||
    !/^[a-f0-9]{64}$/.test(expectedSha256)||sha256(packageJsonBytes)!==expectedSha256)fail();
 let manifest;
 try{manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(packageJsonBytes));}catch{fail();}
 const m=manifest&&typeof manifest.packageManager==='string'?pnpmPin.exec(manifest.packageManager):null;
 if(!m)fail();
 return {version:m[1],sha512:m[2]};
}
// Accept only a v9 lockfile in which every package resolves by registry
// integrity alone. Tarball URLs, git, directory and file sources, and any URL,
// are rejected, so the fetch below can only reach the public npm registry
// for content that pnpm verifies against these hashes.
export function inspectPnpmLock(bytes,expectedSha256){
 if(!Buffer.isBuffer(bytes)||bytes.length<20||bytes.length>maxLock||
    !/^[a-f0-9]{64}$/.test(expectedSha256)||sha256(bytes)!==expectedSha256)fail();
 let text;
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{fail();}
 if(text.includes('\0')||text.includes('://')||!/^lockfileVersion: '9\.0'\r?\n/.test(text))fail();
 let count=0;
 for(const raw of text.split('\n')){
  const line=raw.endsWith('\r')?raw.slice(0,-1):raw;
  if(!/^\s+resolution:/.test(line))continue;
  if(!resolutionLine.test(line))fail();
  count++;
 }
 if(!count||count>maxPackages)fail();
 return {packages:count,patches:lockPatches(text)};
}
const unquote=(a,b,c)=>a??b??c;
// A patched dependency is the one workspace setting pnpm needs to fetch a
// store, because it applies the patch while importing the package. The lockfile
// names each patch by hash; pnpm itself rejects a patch file with another hash.
function lockPatches(text){
 const lines=text.split('\n').map(l=>l.endsWith('\r')?l.slice(0,-1):l);
 const start=lines.indexOf('patchedDependencies:');
 if(start<0)return [];
 const out=[];
 for(let i=start+1;i<lines.length&&lines[i].startsWith('  ');i++){
  const m=/^ {2}(?:'([^']+)'|([^\s:']+)): ([a-f0-9]{20,64})$/.exec(lines[i]);
  const key=m&&unquote(m[1],m[2]);
  if(!key||!patchKey.test(key)||out.length>=maxPatches||out.includes(key))fail();
  out.push(key);
 }
 if(!out.length)fail();
 return out;
}
// Only the patchedDependencies block of the workspace file is read, and its
// keys must be exactly those the lockfile lists. Nothing else in the file,
// such as registries or hooks, ever reaches the trusted runner.
export function workspacePatchPaths(bytes,keys){
 if(!Buffer.isBuffer(bytes)||bytes.length>maxWorkspace)fail();
 let text;
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{fail();}
 const lines=text.split('\n').map(l=>l.endsWith('\r')?l.slice(0,-1):l);
 const start=lines.indexOf('patchedDependencies:');
 if(start<0)fail();
 const map=new Map();
 for(let i=start+1;i<lines.length&&lines[i].startsWith('  ');i++){
  if(/^\s*#/.test(lines[i]))continue;
  const m=/^ {2}(?:'([^']+)'|"([^"]+)"|([^\s:'"]+)): ?(?:'([^']+)'|"([^"]+)"|(\S+))$/.exec(lines[i]);
  const key=m&&unquote(m[1],m[2],m[3]),path=m&&unquote(m[4],m[5],m[6]);
  if(!key||!patchPath.test(path)||path.includes('..')||map.has(key))fail();
  map.set(key,path);
 }
 if(map.size!==keys.length||keys.some(k=>!map.has(k)))fail();
 return keys.map(key=>({key,path:map.get(key)}));
}
async function download(url,deadline){
 if(Date.now()>deadline)fail();
 const response=await new Promise((res,rej)=>{
  const req=get(url,{timeout:Math.min(30000,deadline-Date.now()),
   headers:{Accept:'application/octet-stream','Accept-Encoding':'identity'}},res);
  req.on('timeout',()=>req.destroy(Error('timeout')));req.on('error',rej);
 });
 if(response.statusCode!==200){response.destroy();fail();}
 const parts=[];let bytes=0;
 for await(const part of response){
  bytes+=part.length;
  if(bytes>maxPnpmTarball||Date.now()>deadline){response.destroy();fail();}
  parts.push(part);
 }
 return Buffer.concat(parts);
}
function treeBytes(dir){
 let total=0;
 for(const name of readdirSync(dir)){
  const path=join(dir,name),st=lstatSync(path);
  if(st.isSymbolicLink())fail();
  if(st.isDirectory()){chmodSync(path,0o755);total+=treeBytes(path);}
  else if(st.isFile()){chmodSync(path,0o644);total+=st.size;}
  else fail();
  if(total>maxStoreBytes)fail();
 }
 return total;
}
// The credentialed controller never runs this. On a disposable hosted runner it
// downloads the pnpm release named by the approved manifest, verifies its
// SHA512, then lets that pnpm fetch only the packages in the approved lockfile
// into a private store. Only the lockfile reaches pnpm: no target source, no
// workspace settings, no lifecycle scripts. The validation container later
// mounts the result read-only and has no network.
export async function preparePublicPnpmCache({snapshotPath,contract}){
 if(process.platform!=='linux'||typeof snapshotPath!=='string'||!snapshotPath||
    resolve(snapshotPath)!==snapshotPath||!contract||!Array.isArray(contract.files))fail();
 const wanted=name=>{
  const f=contract.files.find(x=>x.path===name);
  if(!f||typeof f.sha256!=='string')fail();
  const path=join(snapshotPath,name);
  if(!lstatSync(path).isFile())fail();
  return {bytes:readFileSync(path),sha256:f.sha256};
 };
 const manifest=wanted('package.json'),lock=wanted('pnpm-lock.yaml');
 const pin=parsePnpmPin(manifest.bytes,manifest.sha256);
 const {packages,patches:keys}=inspectPnpmLock(lock.bytes,lock.sha256);
 const patches=keys.length?workspacePatchPaths(readFileSync(join(snapshotPath,'pnpm-workspace.yaml')),keys):[];
 const root=mkdtempSync(join(tmpdir(),'oc-public-pnpm-'));
 const cache=join(root,'cache'),tool=join(cache,'pnpm'),store=join(cache,'store'),scratch=join(root,'scratch');
 const deadline=Date.now()+270000;
 try{
  for(const dir of [cache,tool,store,scratch])mkdirSync(dir,{mode:0o700});
  const tarball=await download(new URL('https://registry.npmjs.org/pnpm/-/pnpm-'+pin.version+'.tgz'),deadline);
  if(createHash('sha512').update(tarball).digest('hex')!==pin.sha512)fail();
  const file=join(root,'pnpm.tgz');
  writeFileSync(file,tarball,{flag:'wx',mode:0o600});
  const base={PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',HOME:root,LANG:'C'};
  const untar=spawnSync('tar',['-xzf',file,'-C',tool,'--strip-components=1','--no-same-owner',
   '--no-same-permissions'],{env:base,stdio:['ignore','ignore','pipe'],timeout:60000,maxBuffer:65536});
  if(untar.error||untar.status!==0||!lstatSync(join(tool,'bin','pnpm.cjs')).isFile())fail();
  writeFileSync(join(scratch,'pnpm-lock.yaml'),lock.bytes,{flag:'wx',mode:0o600});
  if(patches.length){
   for(const p of patches){
    const from=join(snapshotPath,p.path),to=join(scratch,p.path);
    const st=lstatSync(from);
    if(!st.isFile()||st.size>maxPatchBytes)fail();
    mkdirSync(dirname(to),{recursive:true,mode:0o700});
    writeFileSync(to,readFileSync(from),{flag:'wx',mode:0o600});
   }
   writeFileSync(join(scratch,'pnpm-workspace.yaml'),'patchedDependencies:\n'+
    patches.map(p=>'  '+JSON.stringify(p.key)+': '+JSON.stringify(p.path)+'\n').join(''),{flag:'wx',mode:0o600});
  }
  const env={...base,CI:'true',NO_COLOR:'1',npm_config_update_notifier:'false',
   pnpm_config_manage_package_manager_versions:'false',pnpm_config_pm_on_fail:'ignore',
   pnpm_config_verify_deps_before_run:'false'};
  const left=deadline-Date.now();
  if(left<10000)fail();
  const fetched=spawnSync(process.execPath,[join(tool,'bin','pnpm.cjs'),'fetch','--ignore-scripts',
   '--store-dir',store],{cwd:scratch,env,stdio:['ignore','ignore','pipe'],timeout:left,maxBuffer:1048576});
  if(fetched.error||fetched.status!==0)fail();
  // pnpm records the scratch project as a symlink under projects/. It only
  // serves store pruning and would dangle once the scratch directory is gone.
  for(const name of readdirSync(store))
   if(/^v\d{1,3}$/.test(name))rmSync(join(store,name,'projects'),{recursive:true,force:true});
  chmodSync(root,0o755);chmodSync(cache,0o755);chmodSync(tool,0o755);chmodSync(store,0o755);
  const bytes=treeBytes(tool)+treeBytes(store);
  rmSync(file,{force:true});
  return {cachePath:cache,packageCount:packages,tarballBytes:bytes,
   cleanup:()=>rmSync(root,{recursive:true,force:true})};
 }catch{rmSync(root,{recursive:true,force:true});fail();}
}
