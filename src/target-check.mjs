import {spawn} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

// The worker's own quick check of a model patch. It is not independent validation.
// Dependencies are installed from the target's lockfile with lifecycle scripts disabled,
// so the check fails only when the patch or the tests fail, not because nothing was installed.
const pnpmPin=/^pnpm@(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\+sha(?:256|384|512)\.[0-9a-f]{16,200})?$/;
const installMs=300000,testMs=120000;
const quiet={GITHUB_TOKEN:'',GH_TOKEN:'',MULTICA_TOKEN:'',DOPPLER_TOKEN:'',CI:'1',
  npm_config_audit:'false',npm_config_fund:'false',npm_config_update_notifier:'false'};

// A patch that only edits documentation is not tested here: the target's own suite may need tools this runner lacks.
// The platform reads the patch again with the same rule and decides; this is only a proposal.
// Keep this rule identical to documentationOnly in the platform's src/patch.ts.
const prose=/\.(?:md|mdx|rst)$/i,docData=/\.(?:md|mdx|rst|txt|ya?ml|json)$/i,testTree=/^(?:tests?|__tests__|spec|fixtures?)$/i;
export function documentationOnly(nameStatus){
  const lines=String(nameStatus).split('\n').filter(Boolean);
  return lines.length>0&&lines.every(line=>{
    const m=/^([AM])\t(.+)$/.exec(line);
    if(!m)return false;
    const parts=m[2].split('/');
    if(parts.some(p=>p.startsWith('.'))||parts.slice(0,-1).some(p=>testTree.test(p)))return false;
    return prose.test(m[2])||(parts.length>1&&parts[0].toLowerCase()==='docs'&&docData.test(m[2]));
  });
}

export function planTargetCheck(pkg,hasFile){
  if(!pkg||typeof pkg!=='object'||typeof pkg.scripts?.test!=='string'||!pkg.scripts.test)return {validation:'no_test_script'};
  const declared=['dependencies','devDependencies','optionalDependencies']
    .some(k=>pkg[k]&&typeof pkg[k]==='object'&&Object.keys(pkg[k]).length);
  const pin=pnpmPin.exec(typeof pkg.packageManager==='string'?pkg.packageManager:'');
  if(declared&&hasFile('pnpm-lock.yaml')&&pin){
    const pnpm=['--yes','pnpm@'+pin[1]];
    return {install:{command:'npx',args:[...pnpm,'install','--frozen-lockfile','--ignore-scripts']},
      test:{command:'npx',args:[...pnpm,'test']}};
  }
  if(declared&&hasFile('package-lock.json')&&!hasFile('pnpm-lock.yaml')&&!hasFile('yarn.lock')){
    return {install:{command:'npm',args:['ci','--ignore-scripts']},test:{command:'npm',args:['test']}};
  }
  // No dependencies to install, or a layout this check cannot reproduce: keep the plain test.
  return {test:{command:'npm',args:['test']}};
}

// Unlike spawnSync this keeps the event loop free, so a managed session stays connected while tests run.
// Only the end of the output is kept: test runners print their failures last.
export function runBounded(command,args,{cwd,env,timeout}){
  return new Promise(resolve=>{
    const group=process.platform!=='win32';
    const child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe'],windowsHide:true,detached:group});
    let stdout='',timedOut=false;
    const keep=chunk=>{stdout=(stdout+chunk).slice(-65536)};
    child.stdout.on('data',keep);child.stderr.on('data',keep);
    const timer=setTimeout(()=>{timedOut=true;try{group?process.kill(-child.pid,'SIGKILL'):child.kill('SIGKILL')}catch{}},timeout);
    child.on('error',()=>{clearTimeout(timer);resolve({status:127,stdout:'',stderr:''})});
    child.on('close',status=>{clearTimeout(timer);resolve({status:timedOut?124:status??1,stdout,stderr:'',timedOut})});
  });
}
const readable=result=>(String(result.stdout??'')+String(result.stderr??''))
  .replace(/\u001b\[[0-9;?]*[A-Za-z]/g,'').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim().slice(-6000);

export async function checkTarget(target,run,{install=true}={}){
  const manifest=join(target,'package.json');
  if(!existsSync(manifest))return {validation:'no_package_json'};
  const plan=planTargetCheck(JSON.parse(readFileSync(manifest,'utf8')),name=>existsSync(join(target,name)));
  if(plan.validation)return {validation:plan.validation};
  const env={...process.env,...quiet};
  if(plan.install&&install){
    const installed=await run(plan.install.command,plan.install.args,{cwd:target,timeout:installMs,env});
    if(installed.status!==0)return {validation:'failed',stage:'install',output:readable(installed),timedOut:!!installed.timedOut};
  }
  const check=await run(plan.test.command,plan.test.args,{cwd:target,timeout:testMs,env});
  return check.status===0?{validation:'passed',stage:'test'}:
    {validation:'failed',stage:'test',output:readable(check),timedOut:!!check.timedOut};
}
