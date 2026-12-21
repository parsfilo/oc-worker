import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {buildIsolatedInvocation,verifyInvocation} from '../src/isolated-validation.mjs';
const base={policy:'npm-ci-test',image:'docker.io/library/node@sha256:'+'a'.repeat(64),
 snapshotPath:resolve('fixture-snapshot'),planSha256:'b'.repeat(64),tree:'c'.repeat(40),runId:12};
test('isolated npm contract is pinned, offline, non-root and read-only',()=>{
 const v=buildIsolatedInvocation(base);
 assert.equal(v.command,'docker');
 for(const pair of [['--pull','never'],['--network','none'],['--user','65534:65534'],
  ['--cap-drop','ALL'],['--security-opt','no-new-privileges=true'],['--memory','3g'],['--memory-swap','3g'],['--pids-limit','128']]){
  const index=v.args.indexOf(pair[0]);assert.ok(index>=0);assert.equal(v.args[index+1],pair[1]);
 }
 assert.ok(v.args.includes('--read-only'));assert.ok(v.args.includes('--rm'));
 assert.ok(v.args.includes('/workspace/node_modules:rw,nosuid,nodev,exec,size=1536m,mode=1777'));
 assert.ok(!v.args.some(arg=>typeof arg==='string'&&arg.includes('type=volume,')));
 assert.ok(v.args.includes('type=bind,source='+base.snapshotPath+',target=/workspace,readonly'));
 assert.ok(v.args.includes('npm_config_offline=true'));
 assert.ok(v.args.includes('npm_config_userconfig=/tmp/oc-user.npmrc'));
 assert.ok(v.args.includes('npm_config_globalconfig=/tmp/oc-global.npmrc'));
 assert.equal(v.args.at(-1),'npm ci --offline --ignore-scripts --no-audit --no-fund && exec npm --offline --ignore-scripts test');
 assert.equal(v.executionVerified,false);assert.equal(v.publishable,false);
 assert.equal(verifyInvocation(v,base),true);
});
test('Python policy uses fixed interpreter and no dependency download',()=>{
 const v=buildIsolatedInvocation({...base,policy:'python-unittest',image:'docker.io/library/python@sha256:'+'d'.repeat(64)});
 assert.deepEqual(v.args.slice(-8),['--entrypoint','/usr/local/bin/python3',
  'docker.io/library/python@sha256:'+'d'.repeat(64),'-B','-m','unittest','discover','-s','tests','-p','test_*.py'].slice(-8));
 assert.ok(!v.args.some(a=>a.includes('npm_config')));
 assert.ok(v.args.includes('PYTHONDONTWRITEBYTECODE=1'));
});
test('rejects tags, foreign images, malformed digests, unsafe mount paths and arbitrary policies',()=>{
 for(const change of [{image:'node:latest'},{image:'docker.io/foreign/node@sha256:'+'a'.repeat(64)},
  {image:'docker.io/library/python@sha256:'+'a'.repeat(64)},{image:'docker.io/library/node@sha256:short'},
  {snapshotPath:'relative'},{snapshotPath:base.snapshotPath+',target=/host'},
  {policy:'shell'},{planSha256:'bad'},{runId:0},{tree:'main'}])
  assert.throws(()=>buildIsolatedInvocation({...base,...change}));
});
test('rejects altered invocation and never treats construction as executed tests',()=>{
 const v=buildIsolatedInvocation(base);
 for(const patch of [{executionVerified:true},{publishable:true},{args:v.args.concat('--privileged')},
  {invocationSha256:'f'.repeat(64)},{timeoutMs:999999999}])
  assert.throws(()=>verifyInvocation({...v,...patch},base));
});

test('read-only approved npm cache avoids unnecessary memory copy and keeps logs disposable',()=>{
 const v=buildIsolatedInvocation({...base,cacheMounted:true});
 assert.ok(v.args.includes('npm_config_cache=/approved-cache'));
 assert.ok(v.args.includes('npm_config_logs_dir=/tmp/npm-logs'));
 assert.ok(v.args.includes('/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777'));
 assert.ok(!v.args.includes('npm_config_cache=/tmp/npm-cache'));
 assert.equal(verifyInvocation(v,{...base,cacheMounted:true}),true);
 assert.throws(()=>verifyInvocation(v,base));
 assert.throws(()=>buildIsolatedInvocation({...base,cacheMounted:'true'}));
 assert.throws(()=>buildIsolatedInvocation({...base,policy:'python-unittest',
  image:'docker.io/library/python@sha256:'+'d'.repeat(64),cacheMounted:true}));
});
test('PostgreSQL policy still refuses external network and unapproved image invocation',()=>{
 const pg=buildIsolatedInvocation({...base,policy:'npm-ci-postgres16',cacheMounted:true});
 assert.ok(pg.args.includes('/workspace/node_modules:rw,nosuid,nodev,exec,size=1536m,mode=1777'));
 assert.ok(pg.args.includes('npm_config_cache=/approved-cache'));
 const n=pg.args.indexOf('--network');
 assert.equal(pg.args[n+1],'none');
 assert.ok(pg.args.at(-1).includes('db:migrate'));
 assert.equal(verifyInvocation(pg,{...base,policy:'npm-ci-postgres16',cacheMounted:true}),true);
 assert.throws(()=>verifyInvocation({...pg,args:pg.args.map(v=>v==='none'?'host':v)},
  {...base,policy:'npm-ci-postgres16',cacheMounted:true}));
 assert.equal(pg.publishable,false);
});

test('pnpm policy needs the approved cache, a writable store tmpfs and no network',()=>{
 const input={...base,policy:'pnpm-frozen-test',cacheMounted:true};
 assert.throws(()=>buildIsolatedInvocation({...base,policy:'pnpm-frozen-test'}));
 const v=buildIsolatedInvocation(input);
 const n=v.args.indexOf('--network');assert.equal(v.args[n+1],'none');
 assert.ok(v.args.includes('/pnpm-store:rw,nosuid,nodev,noexec,size=768m,mode=1777'));
 for(const flag of ['--memory','--memory-swap'])assert.equal(v.args[v.args.indexOf(flag)+1],'4g');
 assert.ok(v.args.includes('/workspace/node_modules:rw,nosuid,nodev,exec,size=1536m,mode=1777'));
 assert.ok(v.args.includes('type=bind,source='+base.snapshotPath+',target=/workspace,readonly'));
 assert.ok(v.args.includes('pnpm_config_minimum_release_age=0'));
 assert.ok(!v.args.some(a=>a.startsWith('npm_config_offline')));
 assert.ok(v.args.at(-1).includes('install --offline --frozen-lockfile --ignore-scripts'));
 assert.ok(v.args.at(-1).endsWith('exec node /approved-cache/pnpm/bin/pnpm.cjs run test'));
 assert.equal(verifyInvocation(v,input),true);
 assert.throws(()=>buildIsolatedInvocation({...input,image:'docker.io/library/python@sha256:'+'d'.repeat(64)}));
});
