import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planRetirement,createArchive,archiveIdentity} from '../src/repair-retirement.mjs';
const workspace='11111111-1111-1111-1111-111111111111',project='22222222-2222-2222-2222-222222222222',issueUuid='33333333-3333-3333-3333-333333333333';
const repository='parsfilo/oc-worker',head='a'.repeat(40),next='b'.repeat(40),workflow='c'.repeat(40);
const issue={id:issueUuid,identifier:'OASL-25',workspace_id:workspace,project_id:project,status:'done',assignee_id:null};
const entry={number:15,expectedHead:head,branch:'repair/pilot',allowedPath:'src/worker.mjs',issue:issue.identifier,issueUuid,model:'opencode/deepseek-v4.1-flash-free',state:'ready',expiresAt:'2026-12-16T00:01:00Z'};
const attempt={phase:'published',headSha:head,newHead:next,workflowSha:workflow,runId:'123',dispatchKey:'repair-'+'d'.repeat(32)};
const journal={version:1,repository,number:15,initialHead:head,currentHead:next,branch:entry.branch,allowedPath:entry.allowedPath,issue:entry.issue,model:entry.model,workspace,project,attempts:[attempt]};
const pr={number:15,state:'MERGED',author:{login:'parsfilo'},headRepository:{nameWithOwner:repository},isCrossRepository:false,baseRefName:'main',headRefName:entry.branch,headRefOid:next};
const run={id:123,head_sha:workflow,repository:{full_name:repository},actor:{login:'parsfilo'},triggering_actor:{login:'parsfilo'},head_branch:'main',path:'.github/workflows/remote-worker.yml',event:'workflow_dispatch',run_attempt:1,status:'completed',conclusion:'success',html_url:'https://github.com/'+repository+'/actions/runs/123',display_title:'Remote worker '+attempt.dispatchKey};
const input={number:15,workspace,project,entry,journal,journalText:JSON.stringify(journal),pr,issue,runs:[run],now:'2026-12-16T00:10:00Z'};
test('closed exact PR and terminal worker preserve full record with hashes',()=>{
 const archive=createArchive(input);
 assert.equal(archive.proof.reason,'closed_terminal');
 assert.deepEqual(JSON.parse(archive.journalText),journal);
 assert.deepEqual(JSON.parse(archive.entryText),entry);
 assert.equal(archiveIdentity({...input,archive,issueUuid}).state,'verified');
 assert.equal(archiveIdentity({...input,archive,issueUuid,entry:null,journalText:null}).state,'verified');
 assert.equal(createArchive({...input,entry:null}).proof.reason,'closed_terminal');
 assert.throws(()=>archiveIdentity({...input,archive,issueUuid,entry:{...entry,state:'blocked'}}));
 assert.throws(()=>archiveIdentity({...input,archive,issueUuid,journalText:input.journalText+' '}));
 assert.throws(()=>archiveIdentity({...input,archive:{...archive,journalText:'tampered'},issueUuid}));
});
test('open, active, assigned, identity drift or uncertain publication never retire',()=>{
 for(const patch of [{pr:{...pr,state:'OPEN'}},{pr:{...pr,headRefOid:head}},{issue:{...issue,status:'in_review'}},{issue:{...issue,assignee_id:'other'}},{issue:{...issue,id:workspace}},{entry:{...entry,state:'queued'}},{runs:[{...run,status:'in_progress'}]},{runs:[{...run,run_attempt:2}]},{runs:[{...run,head_sha:head}]},{runs:[{...run,display_title:'Remote worker'}]},{runs:[]}])assert.throws(()=>planRetirement({...input,...patch}));
 for(const phase of ['intent','publishing'])assert.throws(()=>planRetirement({...input,journal:{...journal,attempts:[{...attempt,phase}]}}));
});
test('expired known terminal unpublished run may retire only with closed unchanged PR',()=>{
 const pending={...journal,currentHead:head,attempts:[{...attempt,phase:'running',newHead:''}]};
 const args={...input,entry:{...entry,state:'expired'},journal:pending,journalText:JSON.stringify(pending),pr:{...pr,state:'CLOSED',headRefOid:head}};
 assert.equal(createArchive(args).proof.reason,'expired_terminal_unpublished');
 assert.throws(()=>planRetirement({...args,now:'2026-12-16T00:00:00Z'}));
 assert.throws(()=>planRetirement({...args,entry:{...entry,state:'blocked'}}));
 assert.throws(()=>planRetirement({...args,journal:{...pending,attempts:[{...pending.attempts[0],pushCount:1}]}}));
 assert.equal(createArchive({...args,journal:null,journalText:null,runs:[]}).proof.reason,'closed_without_attempt');
});
test('archive is published before active records removed and controller rejects tombstone',()=>{
 const queue=readFileSync(new URL('../scripts/repair-queue.ps1',import.meta.url),'utf8');
 const controller=readFileSync(new URL('../scripts/repair-pr.ps1',import.meta.url),'utf8');
 assert.ok(queue.indexOf('[IO.File]::Move($tmp,$archivePath)')<queue.indexOf('Remove-Item -LiteralPath $journalPath'));
 assert.match(queue,/Repair permanently retired/);
 assert.match(controller,/oc-repair-archive-/);
 assert.match(queue,/FileShare\]::None/);
 assert.match(controller,/FileShare\]::None/);
});
