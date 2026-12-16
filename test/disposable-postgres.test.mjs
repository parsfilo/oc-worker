import test from 'node:test';
import assert from 'node:assert/strict';
import {startDisposablePostgres,disposablePostgresImage,
 disposablePostgresTestEnv} from '../src/disposable-postgres.mjs';

function fake(options={}){
 const calls=[],id='a'.repeat(64);
 const call=(args)=>{
  calls.push([...args]);
  if(args[0]==='image')return {exitCode:0,timedOut:false,
   stdout:JSON.stringify(['postgres@'+disposablePostgresImage.split('@')[1]])};
  if(args[0]==='create')return {exitCode:0,timedOut:false,stdout:id+'\n'};
  if(args[0]==='start')return {exitCode:0,timedOut:false,stdout:id+'\n'};
  if(options.failDatabase&&args.some(x=>x==='CREATE DATABASE portfolio_test'))
   return {exitCode:1,timedOut:false,stdout:'',stderr:''};
  return {exitCode:0,timedOut:false,stdout:'',stderr:''};
 };
 return {calls,call,id};
}
test('PostgreSQL test service is pinned, local-only and has disposable bounded storage',async()=>{
 const f=fake(),p=await startDisposablePostgres({runId:12,planSha256:'b'.repeat(64),call:f.call});
 assert.equal(p.containerId,f.id);
 assert.equal(p.network,'container:'+f.id);
 const create=f.calls.find(a=>a[0]==='create');
 assert.ok(create);
 for(const [flag,value] of [['--network','none'],['--read-only','--cap-drop'],
  ['--user','70:70'],['--memory','768m']]){
  const i=create.indexOf(flag);assert.ok(i>=0);
  if(flag!=='--read-only')assert.equal(create[i+1],value);
 }
 assert.ok(create.some(a=>a.includes('size=384m,mode=1777')));
 assert.ok(create.includes('--cap-drop'));assert.ok(create.includes('ALL'));
 assert.ok(create.includes('--pull'));assert.ok(create.includes('never'));
 assert.ok(create.includes(disposablePostgresImage));
 assert.ok(!create.includes('--privileged'));
 assert.ok(!create.includes('--publish'));
 assert.ok(!create.includes('-p'));
 assert.ok(f.calls.some(a=>a.includes('127.0.0.1')));
 assert.ok(f.calls.some(a=>a.includes('CREATE DATABASE portfolio_test')));
 const all=p.env.join(' ');
 assert.ok(all.includes('CONTENT_HISTORY_TEST_DATABASE_URL=postgresql://portfolio@127.0.0.1:5432/portfolio_test'));
 assert.ok(!all.includes('GH_TOKEN'));
 assert.ok(!all.includes('DOPPLER_TOKEN'));
 assert.deepEqual(p.env,disposablePostgresTestEnv());
});
test('PostgreSQL startup failure cleans up its own container and rejects',async()=>{
 const f=fake({failDatabase:true});
 await assert.rejects(startDisposablePostgres({runId:12,planSha256:'b'.repeat(64),call:f.call}));
 assert.deepEqual(f.calls.at(-1),['rm','-f','-v',f.id]);
});
test('PostgreSQL cannot be started with invalid run or plan identity',async()=>{
 const f=fake();
 for(const data of [{runId:0},{runId:1.5},{planSha256:'bad'},{call:null}]){
  await assert.rejects(startDisposablePostgres({...{
   runId:12,planSha256:'b'.repeat(64),call:f.call},...data}));
 }
 assert.equal(f.calls.length,0);
});
