import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {decodeEnvelope,validateEnvelope,queryPublicQuality,publicFailureReason} from './public-quality.mjs';
const tool={name:'refresh',description:'Read current public SonarQube and Codacy findings for this fixed PR revision. No arguments, credentials or writes. An unverified result is not a pass.',inputSchema:{type:'object',properties:{},additionalProperties:false}};
const protocols=new Set(['2024-11-05','2025-03-26','2025-06-18','2025-11-25']);
const fail=reason=>({content:[{type:'text',text:JSON.stringify({state:'unverified',reason})}],isError:true});
export function createQualitySession(envelope,{query=queryPublicQuality,clock=Date.now}={}){
 validateEnvelope(envelope,clock());
 let count=0,last=-Infinity,busy=false;
 return async function call(name,args={}){
  if(name!=='refresh'||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)return fail('invalid_tool_request');
  try{validateEnvelope(envelope,clock());}catch{return fail('scope_expired');}
  const t=clock();
  if(busy||count>=3||t-last<15000)return fail('query_budget_or_cooldown');
  count++;last=t;busy=true;
  try{
   const v=await query(envelope,{now:t});
   validateEnvelope(envelope,clock());
   return {content:[{type:'text',text:JSON.stringify(v)}]};
  }catch(error){return fail(publicFailureReason(error,'public_quality_unavailable_or_revision_changed'));}
  finally{busy=false;}
 };
}
export function createMcpHandler(call){
 let initialized=false;
 return async m=>{
  if(!m||m.jsonrpc!=='2.0'||typeof m.method!=='string')return null;
  if(m.id===undefined)return null;
  if(!(typeof m.id==='string'&&m.id.length<=128||Number.isSafeInteger(m.id)))return null;
  const result=value=>({jsonrpc:'2.0',id:m.id,result:value});
  const error=(code,message)=>({jsonrpc:'2.0',id:m.id,error:{code,message}});
  if(m.method==='initialize'){
   if(initialized)return error(-32600,'Already initialized');
   initialized=true;return result({protocolVersion:protocols.has(m.params?.protocolVersion)?m.params.protocolVersion:'2025-11-25',
    capabilities:{tools:{listChanged:false}},serverInfo:{name:'quality-live',version:'1.0.0'}});
  }
  if(!initialized)return error(-32002,'Not initialized');
  if(m.method==='ping')return result({});
  if(m.method==='tools/list')return result({tools:[tool]});
  if(m.method==='tools/call')return result(await call(m.params?.name,m.params?.arguments??{}));
  return error(-32601,'Method not found');
 };
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  if(process.argv.length!==3)throw Error('Missing scope');
  const handle=createMcpHandler(createQualitySession(decodeEnvelope(process.argv[2])));
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  let n=0;
  for await(const line of lines){
   if(++n>60||line.length>16384)break;
   try{const reply=await handle(JSON.parse(line));if(reply)process.stdout.write(JSON.stringify(reply)+'\n');}
   catch{break;}
  }
 }catch{process.stderr.write('Quality MCP unavailable\n');process.exitCode=1;}
}
