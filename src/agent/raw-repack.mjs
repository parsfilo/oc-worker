import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const recipe='raw-xz-repack-v1';
const script=fileURLToPath(new URL('./raw-repack.py',import.meta.url));
/** A fixed native subprocess with no inherited environment, interpreter import
 * path, arbitrary code, shell interpolation or agent tools. Linux-only. */
export function runRawRepack(plan,inputsDir,outDir,signal,timeoutMs=10000){
  return new Promise((resolve,reject)=>{
    if(process.platform!=='linux'||signal?.aborted){reject(Error('Deterministic repack requires an available Linux computer'));return}
    const input=JSON.stringify(plan);
    if(Buffer.byteLength(input)>4096){reject(Error('Deterministic repack plan too large'));return}
    const child=spawn('/usr/bin/python3',['-I','-S',script,inputsDir,outDir],{
      env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',LC_ALL:'C.UTF-8'},stdio:['pipe','pipe','pipe'],detached:true
    });
    let stdout='',stderr=0,failed=false,settled=false;
    const kill=()=>{failed=true;try{process.kill(-child.pid,'SIGKILL')}catch{}};
    const timer=setTimeout(kill,Number.isSafeInteger(timeoutMs)?Math.max(1,Math.min(10000,timeoutMs)):10000);
    const finish=(error,proof)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',kill);
      if(error)reject(error);else resolve(proof);
    };
    signal?.addEventListener('abort',kill,{once:true});
    child.stdin.on('error',kill);
    child.stdout.on('data',chunk=>{stdout+=chunk.toString('utf8');if(Buffer.byteLength(stdout)>8192)kill()});
    child.stderr.on('data',chunk=>{stderr+=chunk.length;if(stderr>1024)kill()});
    child.on('error',()=>finish(Error('Deterministic verifier could not start')));
    child.on('close',code=>{
      if(failed||code!==0)return finish(Error(failed?'Deterministic verifier stopped or exceeded a resource bound':'Deterministic verifier rejected the exact input'));
      try{
        const proof=JSON.parse(stdout);
        if(proof.recipe!==recipe||proof.digest!==plan.digest)throw Error();
        finish(null,proof);
      }catch{finish(Error('Invalid deterministic verifier receipt'))}
    });
    child.stdin.end(input);
    if(signal?.aborted)kill();
  });
}
