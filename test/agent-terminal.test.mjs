import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createPtyTerminal,eligibleTerminal} from '../src/agent/terminal.mjs';

test('only an owner-authorized public/synthetic computer job can advertise terminal',()=>{
  const job={terminalAllowed:true,prompt:'',workspace:{mode:'none'},dataClass:'synthetic',inputFiles:[]};
  assert.equal(eligibleTerminal(job),true);
  for(const patch of [{terminalAllowed:false},{prompt:'agent'},{workspace:{mode:'git'}},{dataClass:'private'},{inputFiles:[{}]},{carry:'data'},{kit:{}}])
    assert.equal(eligibleTerminal({...job,...patch}),false);
});
test('Linux genuine isolated PTY: state, resize, ANSI, Ctrl+C and cleanup', {skip:process.platform!=='linux',timeout:20000},async t=>{
  let text='',opened=false,ended=false,failed=false,exitCode=null;
  const terminal=createPtyTerminal(m=>{
    if(m.op==='opened')opened=true;
    if(m.op==='output')text+=Buffer.from(m.data,'base64').toString();
    if(m.op==='exit'){ended=true;exitCode=m.code}
    if(m.op==='error')failed=true;
    return true;
  });
  t.after(()=>terminal.close());
  const terminalId=randomUUID(),frame=x=>terminal.frame({terminalId,...x});
  const send=s=>frame({op:'input',data:Buffer.from(s).toString('base64')});
  const wait=async pred=>{const until=Date.now()+6000;while(!pred()&&!failed&&Date.now()<until)await delay(25);assert.ok(pred(),failed?'PTY failed':'PTY timed out: '+text.slice(-300))};
  frame({op:'open',cols:80,rows:24});
  await wait(()=>opened);
  send("test -t 0 && test -t 1 && printf 'TTY-%s\\n' OK; printf 'UID-%s\\n' \"$(id -u)\"; test -z \"$ACTIONS_ID_TOKEN_REQUEST_TOKEN\" && printf 'ENV-%s\\n' CLEAN; cd /tmp; export OC_TEST=stable\n");
  await wait(()=>text.includes('TTY-OK')&&text.includes('UID-65534')&&text.includes('ENV-CLEAN'));
  send("printf 'STATE-%s-%s\\n' \"$PWD\" \"$OC_TEST\"; printf '\\033[31mANSI-%s\\033[0m\\n' RED\n");
  await wait(()=>text.includes('STATE-/tmp-stable')&&text.includes('\x1b[31mANSI-RED\x1b[0m'));
  frame({op:'resize',cols:103,rows:33});send("stty size; printf 'START-%s\\n' SLEEP; sleep 30\n");
  await wait(()=>text.includes('33 103')&&text.includes('START-SLEEP'));
  await delay(150);send('\x03');send("printf 'INT-%s\\n' \"$?\"\n");
  await wait(()=>text.includes('INT-130'));
  send('exit 7\n');
  await wait(()=>ended);
  assert.equal(failed,false);
  assert.equal(exitCode,7);
});
