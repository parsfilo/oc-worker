import {readFileSync,writeFileSync,appendFileSync,existsSync,lstatSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {safeFile} from './tool-file.mjs';
const kinds=new Set(['step_start','step_finish','tool_use','tool_result','tool','text','reasoning','error','session_start','session_end']);
const tools=new Set(['execute','shell','bash','read','write','edit','patch','glob','grep','skill','task','list','question','todo','todowrite','webfetch','websearch','repo-scope_current']);
const browser=new Set(['new_page','navigate_page','list_pages','select_page','take_snapshot','click','evaluate_script','press_key','wait_for','take_screenshot','close_page','fill','hover','scroll','resize_page','list_console_messages','list_network_requests']);
const states=new Set(['completed','error','running','pending']);
export const MAX_BATCHES=36, MAX_EVENTS=2000, MAX_BYTES=512*1024;
// The platform reads at most 64 KiB per snapshot, including the command proof. The rest follows in the next batch.
export const MAX_BATCH_EVENTS=120;
function metadata({runId,attempt,headSha,batch}){
 if(typeof runId!=='string'||!/^\d{1,16}$/.test(runId)||!Number.isInteger(attempt)||attempt<1||attempt>1000||
    typeof headSha!=='string'||!/^\w{40}$/.test(headSha)||!/^[a-f0-9]{40}$/.test(headSha)||
    !Number.isInteger(batch)||batch<1||batch>MAX_BATCHES)throw new Error('Invalid progress identity');
 return {runId,attempt,headSha,batch};
}
function safeEvent(event){
 if(event?.version!==1||!kinds.has(event.kind)||typeof event.at!=='string'||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.at)||!Number.isFinite(Date.parse(event.at)))
    throw new Error('Invalid progress event');
 const out={version:1,at:event.at,kind:event.kind};
 if(['tool_use','tool_result','tool'].includes(event.kind)){
   const m=/^chrome[-_]devtools_([a-z_]+)$/.exec(typeof event.tool==='string'?event.tool:'');
   out.tool=tools.has(event.tool)?event.tool:m&&browser.has(m[1])?'chrome-devtools_'+m[1]:'unknown';
   out.toolStatus=states.has(event.toolStatus)?event.toolStatus:'unknown';
   const file=safeFile(event.file);
   if(file)out.file=file;
 }
 if(event.kind==='text')out.characters=Number.isInteger(event.characters)?Math.max(0,Math.min(100000,event.characters)):0;
 return out;
}
export function createSnapshot(source,identity,cursor=0){
 const ids=metadata(identity);
 if(typeof source!=='string'||Buffer.byteLength(source)>MAX_BYTES||!Number.isInteger(cursor)||cursor<0||cursor>MAX_EVENTS)
   throw new Error('Invalid progress source');
 const rows=source.split(/\r?\n/);
 rows.pop(); // Never parse a line that the writer has not finished.
 if(rows.length>MAX_EVENTS||rows.length<cursor)throw new Error('Invalid progress cursor');
 if(rows.length===cursor)return null;
 const events=rows.slice(cursor,cursor+MAX_BATCH_EVENTS).map(line=>safeEvent(JSON.parse(line)));
 return {version:1,...ids,from:cursor+1,through:cursor+events.length,events};
}
export function summarizeSnapshot(snapshot,expected){
 const ids=metadata(expected);
 if(snapshot?.version!==1||Object.keys(ids).some(k=>snapshot[k]!==ids[k])||
    !Number.isInteger(snapshot.from)||!Number.isInteger(snapshot.through)||snapshot.from<1||
    snapshot.through<snapshot.from||snapshot.through>MAX_EVENTS||!Array.isArray(snapshot.events)||
    snapshot.events.length!==snapshot.through-snapshot.from+1)throw new Error('Invalid progress snapshot');
 const events=snapshot.events.map(safeEvent);
 const timeline=events.slice(0,50).map((e,i)=>
   '#'+(snapshot.from+i)+' '+e.at.slice(11,19)+'Z '+e.kind+
   (e.tool?' '+e.tool+' '+e.toolStatus+(e.file?' '+e.file:''):e.kind==='text'?' ('+e.characters+' chars)':''));
 const omitted=events.length-timeline.length;
 return {version:1,from:snapshot.from,through:snapshot.through,count:events.length,
   message:'events '+snapshot.from+'-'+snapshot.through+' ('+events.length+') | '+timeline.join('; ')+
   (omitted?' | '+omitted+' additional events in artifact':'')};
}
function readBounded(file){
 const stat=lstatSync(file);
 if(!stat.isFile()||stat.size>MAX_BYTES)throw new Error('Invalid progress file');
 const value=readFileSync(file,'utf8');
 if(Buffer.byteLength(value)>MAX_BYTES)throw new Error('Oversize progress file');
 return value;
}
async function main(){
 const [op,...args]=process.argv.slice(2);
 if(op==='capture'){
   const state=join(process.env.RUNNER_TEMP??'', 'oc-live-progress');
   if(!process.env.RUNNER_TEMP||!process.env.GITHUB_OUTPUT)throw new Error('Missing runner context');
   const identity={runId:process.env.GITHUB_RUN_ID,attempt:Number(process.env.GITHUB_RUN_ATTEMPT),headSha:process.env.GITHUB_SHA,batch:Number(args[0])};
   metadata(identity);
   const cursorPath=join(state,'cursor');
   const cursor=existsSync(cursorPath)?Number(readBounded(cursorPath).trim()):0;
   for(let i=0;i<15&&!existsSync(join(state,'exit'));i++)await sleep(1000);
   const live=resolve('output','live.json');
   if(existsSync(live)){
     const frame=JSON.parse(readBounded(live));
     if(frame.runId!==identity.runId||frame.headSha!==identity.headSha||frame.attempt!==identity.attempt||
        frame.version!==1||frame.repo!==process.env.GITHUB_REPOSITORY||
        !Array.isArray(frame.events)||!frame.events.length||frame.events.length>300)throw Error('Invalid live identity');
     writeFileSync(join(state,'snapshot.json'),JSON.stringify({...frame,batch:identity.batch}),{mode:0o600});
     appendFileSync(process.env.GITHUB_OUTPUT,'ready=true\nthrough='+frame.events.length+'\n');
     return;
   }
   const file=resolve('output','events.jsonl');
   const snapshot=existsSync(file)?createSnapshot(readBounded(file),identity,cursor):null;
   if(snapshot){
     const controlFile=resolve('output','task-control.json');
     const control=existsSync(controlFile)?JSON.parse(readBounded(controlFile)):null;
     if(control&&(control.runId!==identity.runId||control.headSha!==identity.headSha||control.attempt!==identity.attempt||
        control.repo!==process.env.GITHUB_REPOSITORY||control.events?.length>300))throw Error('Invalid task control identity');
     const encoded=JSON.stringify(control?{...snapshot,control}:snapshot)+'\n';
     if(Buffer.byteLength(encoded)>MAX_BYTES)throw new Error('Oversize progress snapshot');
     writeFileSync(join(state,'snapshot.json'),encoded,{mode:0o600});
     appendFileSync(process.env.GITHUB_OUTPUT,'ready=true\nthrough='+snapshot.through+'\n');
     console.log('Progress events '+snapshot.from+'-'+snapshot.through);
   }else appendFileSync(process.env.GITHUB_OUTPUT,'ready=false\n');
 }else if(op==='summary'&&args.length===5){
   const [file,runId,attempt,headSha,batch]=args;
   console.log(JSON.stringify(summarizeSnapshot(JSON.parse(readBounded(file)),{runId,attempt:Number(attempt),headSha,batch:Number(batch)})));
 }else throw new Error('Invalid live progress command');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{await main();}catch{console.error('Live progress validation failed');process.exitCode=1;}
}
