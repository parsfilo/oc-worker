// Export only a requested new test or a single existing source edit.
import {createHash} from 'node:crypto';
import {lstatSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {TextDecoder} from 'node:util';

const hash=data=>createHash('sha256').update(data).digest('hex');
function requireSafe(ok){if(!ok)throw Error('Unsafe live test output')}
export function snapshot(root){
  const entries=new Map();
  function walk(dir){
    for(const name of readdirSync(join(root,dir))){
      const path=join(dir,name),file=join(root,path),s=lstatSync(file);
      if(s.isDirectory()){entries.set(path,'dir');walk(path);continue}
      requireSafe(s.isFile()&&s.nlink===1);
      entries.set(path,s.mode+':'+hash(readFileSync(file)));
    }
  }
  walk('');
  return entries;
}
export function testPatch(root,before,path){
  requireSafe(/^test\/[a-zA-Z0-9_-]{1,80}\.test\.mjs$/.test(path)&&!before.has(path));
  const after=snapshot(root);
  requireSafe(after.size===before.size+1&&after.has(path));
  for(const [name,value] of before)requireSafe(after.get(name)===value);
  const file=join(root,path),s=lstatSync(file);
  requireSafe(s.isFile()&&s.size>0&&s.size<=18000&&!(s.mode&0o111));
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(file));
  requireSafe(text.trim()&&!/[\0\r]/.test(text)&&text.endsWith('\n'));
  const lines=text.slice(0,-1).split('\n');
  const patch='diff --git a/'+path+' b/'+path+'\nnew file mode 100644\n--- /dev/null\n+++ b/'+path+
    '\n@@ -0,0 +1,'+lines.length+' @@\n'+lines.map(line=>'+'+line+'\n').join('');
  requireSafe(Buffer.byteLength(patch)<=20000);
  return {patch,patchSha256:hash(patch)};
}

export const sourcePath=/^src\/[a-zA-Z0-9_-]{1,80}\.mjs$/;
export function sourceText(root,path){
  requireSafe(sourcePath.test(path));
  const file=join(root,path),s=lstatSync(file);
  requireSafe(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=18000&&!(s.mode&0o111));
  const text=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(readFileSync(file));
  requireSafe(text.trim()&&!/[\0\r]/.test(text)&&text.endsWith('\n'));
  return text;
}
export function sourcePatch(root,before,path,original){
  const after=snapshot(root);
  requireSafe(before.has(path)&&after.size===before.size&&after.has(path));
  for(const [name,value] of before)if(name!==path)requireSafe(after.get(name)===value);
  const current=sourceText(root,path);
  requireSafe(before.get(path)===lstatSync(join(root,path)).mode+':'+hash(original)&&original!==current);
  const a=original.slice(0,-1).split('\n'),b=current.slice(0,-1).split('\n');
  let i=0,j=0;
  while(i<Math.min(a.length,b.length)&&a[i]===b[i])i++;
  while(j<Math.min(a.length,b.length)-i&&a[a.length-j-1]===b[b.length-j-1])j++;
  const start=Math.max(0,i-3),end=Math.max(0,j-3);
  const body=[...a.slice(start,i).map(x=>' '+x),...a.slice(i,a.length-j).map(x=>'-'+x),
    ...b.slice(i,b.length-j).map(x=>'+'+x),...a.slice(a.length-j,a.length-end).map(x=>' '+x)];
  const range=lines=>(start+1)+','+(lines.length-start-end);
  const patch='diff --git a/'+path+' b/'+path+'\n--- a/'+path+'\n+++ b/'+path+'\n@@ -'+range(a)+' +'+range(b)+' @@\n'+body.join('\n')+'\n';
  requireSafe(Buffer.byteLength(patch)<=20000);
  return {patch,patchSha256:hash(patch)};
}

export function bundlePaths(value){
  const paths=value.split(',');
  requireSafe(paths.length>=2&&paths.length<=6&&new Set(paths).size===paths.length);
  requireSafe(paths.every(p=>sourcePath.test(p)||/^test\/[a-zA-Z0-9_-]{1,80}\.test\.mjs$/.test(p)));
  return paths;
}
export function bundlePatch(root,before,paths,originals){
  const after=snapshot(root);
  for(const [name,value] of before)if(!paths.includes(name))requireSafe(after.get(name)===value);
  for(const name of after.keys())requireSafe(before.has(name)||paths.includes(name));
  const patch=paths.map((p,i)=>{
    const baseline=new Map(after);
    if(sourcePath.test(p)){
      baseline.set(p,before.get(p));
      return sourcePatch(root,baseline,p,originals[i]).patch;
    }
    requireSafe(!before.has(p));
    baseline.delete(p);
    return testPatch(root,baseline,p).patch;
  }).join('');
  requireSafe(Buffer.byteLength(patch)<=20000);
  return {patch,patchSha256:hash(patch)};
}
