// Read only literal, repository-owned project candidates at the PR base.
import {createHash} from 'node:crypto';
const token=s=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(s);
export const validRoot=s=>s===''||typeof s==='string'&&s.length<=180&&s.split('/').every(x=>x&&x!=='.'&&x!=='..'&&/^[A-Za-z0-9_.@+-]+$/.test(x));
const configPath=p=>typeof p==='string'&&p.endsWith('sonar-project.properties')&&
 (p==='sonar-project.properties'||p.endsWith('/sonar-project.properties')&&validRoot(p.slice(0,-25)));
const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
export function parseSonarConfig(text,path,repository){
 if(typeof text!=='string'||text.length>65536||!configPath(path))return null;
 const keys=new Set(['sonar.projectKey','sonar.organization','sonar.projectBaseDir','sonar.links.scm']);
 const data={};
 for(const line of text.split(/\r?\n/)){
  const trimmed=line.trim();
  if(!trimmed||trimmed.startsWith('#')||trimmed.startsWith('!'))continue;
  const m=/^(sonar\.[A-Za-z.]+)\s*[:=]/.exec(trimmed);
  if(!m||!keys.has(m[1]))continue;
  const value=trimmed.slice(m[0].length).trim();
  if(Object.hasOwn(data,m[1])||value.includes('\\')||value.includes('$'))return null;
  data[m[1]]=value;
 }
 if(!token(data['sonar.projectKey'])||!token(data['sonar.organization']))return null;
 const root=path==='sonar-project.properties'?'':path.slice(0,-25);
 // A nested config alone does not prove the scanner working directory.
 // Support an explicit static base directory, otherwise request review.
 const declared=data['sonar.projectBaseDir'];
 if(root?declared!==root:declared!==undefined&&declared!=='.')return null;
 if(data['sonar.links.scm']!==undefined&&data['sonar.links.scm']!=='https://github.com/'+repository)return null;
 return {project:data['sonar.projectKey'],organization:data['sonar.organization'],root};
}
export function discoverSonarProjects({repository,baseSha,gh}){
 if(!sha(baseSha))throw Error('Invalid base revision');
 const endpoint='repos/'+repository;
 const tree=gh(endpoint+'/git/trees/'+baseSha+'?recursive=1',
  '--jq','{truncated,tree:[.tree[]|select(.path|endswith("sonar-project.properties"))|{path,sha,type,mode}]}');
 if(tree?.truncated!==false||!Array.isArray(tree.tree)||tree.tree.length<1||tree.tree.length>4)return null;
 const projects=[];
 for(const f of tree.tree){
  if(!configPath(f.path)||!sha(f.sha)||f.type!=='blob'||f.mode!=='100644')return null;
  const blob=gh(endpoint+'/git/blobs/'+f.sha);
  if(blob?.sha!==f.sha||blob.encoding!=='base64'||!Number.isSafeInteger(blob.size)||blob.size<1||blob.size>65536||
     typeof blob.content!=='string'||blob.content.length>100000)return null;
  const buf=Buffer.from(blob.content,'base64');
  if(buf.length!==blob.size||createHash('sha1').update('blob '+buf.length+'\0').update(buf).digest('hex')!==f.sha)return null;
  const project=parseSonarConfig(buf.toString('utf8'),f.path,repository);
  if(!project||projects.some(p=>p.project===project.project))return null;
  projects.push(project);
 }
 return projects.sort((a,b)=>a.project.localeCompare(b.project));
}
export function verifiedCodacyRepository(response,repository,account){
 const r=response?.repository?.repository;
 return r?.provider==='gh'&&r.owner===account&&r.name===repository.split('/')[1]&&r.visibility==='Public';
}
