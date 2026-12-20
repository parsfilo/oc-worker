// Fixed, read-only public task metadata. No FS, network, subprocess or environment access.
import {createInterface} from 'node:readline';
const [repository,revision,profile]=process.argv.slice(2);
if(process.argv.length!==5||!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(repository)||
  !/^[a-f0-9]{40}$/.test(revision)||!['developer','maintenance','review'].includes(profile))process.exit(2);
const scope={repository,revision,profile,visibility:'public',repositoryWrites:profile!=='review'?'candidate_patch_only':'denied',
  publication:'trusted_controller_only'};
const protocols=new Set(['2024-11-05','2025-03-26','2025-06-18','2025-11-25']);
const tools=[{name:'current',description:'Read the controller-pinned public repository, exact revision, and run limitations.',
  inputSchema:{type:'object',additionalProperties:false,properties:{}},annotations:{readOnlyHint:true,openWorldHint:false}}];
let initialized=false,count=0;
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  if(++count>40||line.length>8192)break;
  let m;
  try{m=JSON.parse(line)}catch{break}
  if(m?.jsonrpc!=='2.0'||typeof m.method!=='string'||!(Number.isSafeInteger(m.id)||typeof m.id==='string'&&m.id.length<=100))continue;
  const result=value=>({result:value});
  const error=(code,message)=>({error:{code,message}});
  let response;
  if(m.method==='initialize'&&!initialized){
    initialized=true;
    response=result({protocolVersion:protocols.has(m.params?.protocolVersion)?m.params.protocolVersion:'2025-11-25',
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'repo-scope',version:'1.0.0'}});
  }else if(!initialized)response=error(-32002,'Not initialized');
  else if(m.method==='ping')response=result({});
  else if(m.method==='tools/list')response=result({tools});
  else if(m.method==='tools/call'){
    const args=m.params?.arguments??{};
    response=m.params?.name===tools[0].name&&typeof args==='object'&&!Array.isArray(args)&&!Object.keys(args).length?
      result({content:[{type:'text',text:JSON.stringify(scope)}],structuredContent:scope}):
      error(-32602,'Only the no-argument current scope tool is available');
  }else response=error(-32601,'Method not found');
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,...response})+'\n');
}
