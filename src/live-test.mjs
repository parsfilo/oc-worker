// The only exportable change is one new, unexecuted test in a temporary tree.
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
