import {createHash} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';

const reject=()=>{throw Error('Isolated validation invocation rejected');};
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const sha256=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const safePath=x=>typeof x==='string'&&isAbsolute(x)&&resolve(x)===x&&!/[\r\n\0,]/.test(x);
const policies={
 'npm-ci-test':{
  image:/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/,
  entrypoint:'/bin/sh',
  args:['-ec','npm ci --offline --ignore-scripts --no-audit --no-fund && exec npm --offline --ignore-scripts test'],
  timeoutMs:300000
 },
 'npm-ci-postgres16':{
  image:/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/,
  entrypoint:'/bin/sh',
  args:['-ec','npm ci --offline --ignore-scripts --no-audit --no-fund && npm --offline --ignore-scripts run db:migrate && exec npm --offline --ignore-scripts test'],
  timeoutMs:420000
 },
 'python-unittest':{
  image:/^docker\.io\/library\/python@sha256:[a-f0-9]{64}$/,
  entrypoint:'/usr/local/bin/python3',
  args:['-B','-m','unittest','discover','-s','tests','-p','test_*.py'],
  timeoutMs:120000
 }
};
// Pure invocation contract, not a sandbox or a Docker daemon adapter.
// The maintainer must approve and preload the exact image digest in a
// disposable runner. Never invoke this on the credentialed controller.
// No network, image pulls, secrets, Docker socket or writable source mount.
// npm installs to size-limited, executable tmpfs instead of an
// uncapped disk-backed volume. Its RAM counts against the container
// memory limit (3 GiB), with a second post-install 1.5 GiB size check.
// All temporary mounts disappear on container exit.
// npm is deliberately offline; missing dependencies fail, not retry online.
export function buildIsolatedInvocation({policy,image,snapshotPath,planSha256,tree,runId,cacheMounted=false}){
 if(!Object.hasOwn(policies,policy)||!sha256(planSha256)||typeof tree!=='string'||!/^[a-f0-9]{40}$/.test(tree)||
    !Number.isSafeInteger(runId)||runId<1||!safePath(snapshotPath)||
    typeof cacheMounted!=='boolean'||(cacheMounted&&!['npm-ci-test','npm-ci-postgres16'].includes(policy)))reject();
 const p=policies[policy];
 const npmPolicy=['npm-ci-test','npm-ci-postgres16'].includes(policy);
 if(typeof image!=='string'||!p.image.test(image))reject();
 const name='oc-validation-'+runId+'-'+planSha256.slice(0,16);
 const args=['run','--rm','--pull','never','--name',name,'--network','none','--read-only',
  '--cap-drop','ALL','--security-opt','no-new-privileges=true','--user','65534:65534',
  '--cpus','2','--memory',npmPolicy?'3g':'2g',
  '--memory-swap',npmPolicy?'3g':'2g','--pids-limit','128',
  '--init','--stop-timeout','5','--workdir','/workspace',
  '--mount','type=bind,source='+snapshotPath+',target=/workspace,readonly',
  '--tmpfs',cacheMounted?'/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777':
   '/tmp:rw,nosuid,nodev,noexec,size=384m,mode=1777',
  '--env','HOME=/tmp','--env','CI=true'];
 if(npmPolicy){
  args.push('--tmpfs','/workspace/node_modules:rw,nosuid,nodev,exec,size=1536m,mode=1777',
   '--env','npm_config_cache='+(cacheMounted?'/approved-cache':'/tmp/npm-cache'),
   '--env','npm_config_logs_dir=/tmp/npm-logs','--env','npm_config_userconfig=/tmp/oc-user.npmrc',
   '--env','npm_config_globalconfig=/tmp/oc-global.npmrc','--env','npm_config_offline=true',
   '--env','npm_config_update_notifier=false');
 }else{
  args.push('--env','PYTHONNOUSERSITE=1','--env','PYTHONDONTWRITEBYTECODE=1');
 }
 args.push('--entrypoint',p.entrypoint,image,...p.args);
 const binding={version:1,policy,image,planSha256,tree,runId,name,
  command:'docker',args,timeoutMs:p.timeoutMs};
 return {...binding,invocationSha256:createHash('sha256').update(JSON.stringify(binding)).digest('hex'),
  executionVerified:false,publishable:false};
}
// No child process is started by this module. A future isolated executor
// must independently verify image identity, snapshot permissions, runtime
// isolation, timeout/cleanup and actual exit status. Invocation is not evidence.
export function verifyInvocation(invocation,input){
 const expected=buildIsolatedInvocation(input);
 if(!exact(invocation,Object.keys(expected))||JSON.stringify(invocation)!==JSON.stringify(expected))reject();
 return true;
}
