import {setTimeout as pause} from 'node:timers/promises';

const reject=()=>{throw Error('Disposable PostgreSQL validation rejected');};
const identity=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const good=r=>r?.exitCode===0&&r.timedOut===false;
const image='docker.io/library/postgres@sha256:a21b89cba8b1d2fde2c32d6bf5b50d540ab370ac05e93dfc63ad36a8893341ae';
const url='postgresql://portfolio@127.0.0.1:5432/portfolio_test';

// The database is a synthetic local-only fixture: no real authentication
// secret, host port, external network, permanent volume or credentials.
// PostgreSQL's host-trust mode is ONLY safe inside this network-none
// namespace. Never use the service with a published/host/bridge network.
export const disposablePostgresImage=image;
export function disposablePostgresTestEnv(){
 return [
  '--env','DATABASE_URL='+url,
  '--env','DATABASE_URL_UNPOOLED='+url,
  '--env','DATABASE_DRIVER=node-postgres',
  '--env','CONTACT_NOTIFICATION_TEST_DATABASE_URL='+url,
  '--env','RATE_LIMIT_TEST_DATABASE_URL='+url,
  '--env','DB_PREFLIGHT_TEST_DATABASE_URL='+url,
  '--env','CONTENT_HISTORY_TEST_DATABASE_URL='+url,
  '--env','AUTH_SECRET=ci-e2e-auth-secret-not-used-in-production',
  '--env','SITE_URL=http://127.0.0.1:3100',
  '--env','E2E_GITHUB_FIXTURE=true'
 ];
}
export async function startDisposablePostgres({runId,planSha256,call}){
 if(!Number.isSafeInteger(runId)||runId<1||!/^[a-f0-9]{64}$/.test(planSha256)||
    typeof call!=='function')reject();
 const result=call(['image','inspect','--format','{{json .RepoDigests}}',image],30000);
 const digest=image.slice(image.indexOf('@sha256:'));
 let entries;
 try{entries=JSON.parse(result.stdout.trim());}catch{reject();}
 if(!good(result)||!Array.isArray(entries)||
    !entries.some(x=>typeof x==='string'&&x.endsWith(digest)))reject();
 const name='oc-validation-pg-'+runId+'-'+planSha256.slice(0,16);
 let container=null;
 try{
  const created=call(['create','--name',name,'--pull','never','--network','none','--read-only',
   '--cap-drop','ALL','--security-opt','no-new-privileges=true','--user','70:70',
   '--cpus','1','--memory','768m','--memory-swap','768m','--pids-limit','96',
   '--shm-size','128m',
   '--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,noexec,size=384m,mode=1777',
   '--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777',
   '--entrypoint','/bin/sh',image,'-c','while :; do sleep 60; done'],30000);
  if(!good(created))reject();
  container=identity(created.stdout.trim())?created.stdout.trim():name;
  if(!identity(created.stdout.trim()))reject();
  const start=call(['start',container],20000);
  if(!good(start)||start.stdout.trim()!==container)reject();
  const init=call(['exec','--user','70:70',container,'/usr/local/bin/initdb',
   '-D','/var/lib/postgresql/data/pgdata','--auth-local=trust',
   '--auth-host=trust','--username=portfolio','--no-instructions'],60000);
  if(!good(init))reject();
  const server=call(['exec','-d','--user','70:70',container,'/usr/local/bin/postgres',
   '-D','/var/lib/postgresql/data/pgdata','-c','listen_addresses=127.0.0.1',
   '-c','unix_socket_directories=/tmp','-c','fsync=off','-c','max_connections=80'],15000);
  if(!good(server))reject();
  let ready=false;
  for(let n=0;n<40;n++){
   const health=call(['exec','--user','70:70',container,'/usr/local/bin/pg_isready',
    '-h','127.0.0.1','-U','portfolio','-d','postgres','-q'],2500);
   if(good(health)){ready=true;break;}
   await pause(250);
  }
  if(!ready)reject();
  const db=call(['exec','--user','70:70',container,'/usr/local/bin/psql',
   '-h','127.0.0.1','-U','portfolio','-d','postgres',
   '-v','ON_ERROR_STOP=1','-q','-c','CREATE DATABASE portfolio_test'],15000);
  if(!good(db))reject();
  return {containerId:container,network:'container:'+container,env:disposablePostgresTestEnv()};
 }catch{
  if(container)call(['rm','-f','-v',container],20000);
  reject();
 }
}
