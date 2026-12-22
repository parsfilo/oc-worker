// Refuse a bad job before anything is installed or checked out.
import {appendFileSync} from 'node:fs';
import {identity,unpackJob} from './job.mjs';
const id=identity(process.env),job=unpackJob(process.env.OC_JOB??'');
const seen=await fetch('https://api.github.com/repos/'+id.target,{headers:{accept:'application/vnd.github+json','user-agent':'oc-worker',
  ...(process.env.OC_READ_TOKEN?{authorization:'Bearer '+process.env.OC_READ_TOKEN}:{})}});
if(!seen.ok)throw new Error('Target repository could not be read ('+seen.status+')');
const repo=await seen.json();
if(repo.private!==false||repo.visibility!=='public'||repo.full_name!==id.target)throw new Error('Only public repositories are accepted');
appendFileSync(process.env.GITHUB_OUTPUT,'opencode='+(job.version??'2.6.7')+'\nbase='+(job.base??'')+'\n');
console.log('Job accepted for '+id.target+' at '+id.targetSha.slice(0,7));
