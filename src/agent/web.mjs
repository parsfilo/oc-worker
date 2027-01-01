import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';

const execute=promisify(execFile);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

// Web access of one computer: which free search provider answers, and why a web call failed.

// Both answer without an account. OpenCode moves on by itself only after a 429 or 402, so the choice is made here.
const providers=[['exa','https://mcp.exa.ai/mcp'],['parallel','https://search.parallel.ai/mcp']];

const causes=[
  ['captcha',/captcha|verify (that )?you are (a )?human|cf-chl|just a moment\.\.\./i],
  ['payment required',/\b402\b|requires payment/i],
  ['not authorized',/\b401\b|unauthorized|authentication failed/i],
  ['blocked',/\b403\b|forbidden|access denied/i],
  ['rate limited',/\b429\b|rate.?limit|too many requests/i],
  ['unavailable',/\b50[0234]\b|service unavailable|bad gateway/i],
  ['dns',/ENOTFOUND|EAI_AGAIN|getaddrinfo|could not resolve/i],
  ['timeout',/timed? ?out|ETIMEDOUT|TimeoutError/i],
  ['unreachable',/ECONNREFUSED|ECONNRESET|fetch failed|network error/i],
  ['cancelled',/cancell?ed|interrupted/i],
];
export const webCause=text=>causes.find(([,found])=>found.test(String(text)))?.[0]??'failed';

/** What a finished tool call says. A challenge page that loaded "successfully" is not the page that was asked for. */
export function webResult(tool,ok,out){
  if(!/^web(search|fetch)$/.test(tool??''))return {ok,out};
  const challenge=ok&&/<title>\s*just a moment|cf-chl-|verify you are (a )?human/i.test(String(out).slice(0,600));
  if(ok&&!challenge)return {ok,out};
  return {ok:false,out:'[web: '+(challenge?'captcha':webCause(out))+'] '+out};
}

/** Ask each provider for its tool list. The first that answers is used; the reasons for the others are kept. */
export async function checkSearch(send=fetch){
  const checks=await Promise.all(providers.map(async([id,url])=>{
    try{
      const r=await send(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
        headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
      await r.body?.cancel().catch(()=>{});
      return r.ok?{id,ok:true}:{id,ok:false,cause:webCause('HTTP '+r.status)};
    }catch(e){return {id,ok:false,cause:webCause([e?.name,e?.message,e?.cause?.code].join(' '))}}
  }));
  return {provider:checks.find(x=>x.ok)?.id,checks};
}

/**
 * Extract bounded, page-indexed evidence from an already downloaded PDF attachment.
 * A supplied sourceUrl is a declared source reference, not proof that we downloaded that URL.
 * Poppler is optional: unavailable/image-only/invalid files are explicit, never invented text.
 */
export async function extractPdfEvidence(path,input,{env,maxPages=20,run=execute,programs={info:'pdfinfo',text:'pdftotext'}}={}){
  const base={artifactId:input.id,path:input.path,sha256:input.sha256,...(input.sourceUrl?{declaredSourceUrl:input.sourceUrl}:{})};
  try{
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size<=0||stat.size>50*1024*1024)return {...base,status:'invalid'};
    const bytes=readFileSync(path);
    if(bytes.subarray(0,5).toString()!=='%PDF-'||digest(bytes)!==input.sha256)return {...base,status:'invalid'};
    const opts={env:{...env,LC_ALL:'C'},timeout:15000,maxBuffer:1024*1024,encoding:'utf8',windowsHide:true};
    const info=await run(programs.info,[path],opts);
    const total=Number(/^Pages:\s+(\d+)\s*$/m.exec(info.stdout??'')?.[1]);
    if(!Number.isSafeInteger(total)||total<=0)return {...base,status:'invalid'};
    const count=Math.min(total,Math.max(1,Math.min(20,Math.floor(maxPages))));
    const output=await run(programs.text,['-f','1','-l',String(count),'-layout','-enc','UTF-8',path,'-'],opts);
    if(digest(readFileSync(path))!==input.sha256)return {...base,status:'invalid'};
    const pages=String(output.stdout??'').split('\f');
    if(pages.at(-1)==='')pages.pop();
    if(pages.length!==count)return {...base,status:'invalid',totalPages:total};
    const evidence=pages.map((raw,i)=>{
      const full=raw.trim(),text=full.slice(0,20000);
      return {page:i+1,text,excerpt:text.replace(/\s+/g,' ').slice(0,400),truncated:full.length>text.length};
    });
    return {...base,status:evidence.some(p=>p.text)?'extracted':'empty',totalPages:total,
      pages:evidence,truncated:total>count||evidence.some(p=>p.truncated)};
  }catch(error){
    return {...base,status:error?.code==='ENOENT'?'unavailable':'failed'};
  }
}
