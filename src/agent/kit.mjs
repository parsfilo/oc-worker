// Skills that are not public. They reach a run encrypted, and what such a run reports is encrypted as well.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {gzipSync} from 'node:zlib';
import {openBytes,sealBytes} from './mail.mjs';

/** Wait for the kit, check it and unpack it. Returns its folder, or null when it did not come in time. */
export async function receiveKit({kit,box,dir,read,wait=5*60000,pause=4000}){
  for(const until=Date.now()+wait;Date.now()<until;await delay(pause)){
    const packet=await read(),file=packet&&openBytes(box.key,box.scope+'#kit',packet);
    if(!file||createHash('sha256').update(file).digest('hex')!==kit.sha256)continue;
    mkdirSync(dir,{recursive:true,mode:0o700});
    execFileSync('/usr/bin/tar',['-xzf','-','--no-same-owner'],{cwd:dir,input:file});
    return dir;
  }
  return null;
}
/** The files of a report as one file that only the sender of the job can open. */
export const sealReport=(box,files)=>({'sealed.json':JSON.stringify({v:1,peer:box.peer,
  box:sealBytes(box.key,box.scope+'#report',gzipSync(Buffer.from(JSON.stringify(files)))).toString('base64')})});
