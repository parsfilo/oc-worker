import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {createDesktop,eligibleDesktop,server,relay} from '../src/agent/desktop.mjs';

const job={desktopAllowed:true,terminalAllowed:true,prompt:'',workspace:{mode:'none'},dataClass:'synthetic',inputFiles:[]};
test('a desktop needs an owner computer that may have a terminal and asked for one',()=>{
  assert.equal(eligibleDesktop(job),true);
  for(const patch of [{desktopAllowed:false},{terminalAllowed:false},{prompt:'agent'},{workspace:{mode:'git'}},{dataClass:'private'},{inputFiles:[{}]},{carry:'data'},{kit:{}}])
    assert.equal(eligibleDesktop({...job,...patch}),false);
});

const until=async(what,check)=>{for(let i=0;i<400&&!check();i++)await delay(5);assert.ok(check(),what)};
function fake(){
  const child=new EventEmitter();
  child.stdin=new PassThrough();child.stdout=new PassThrough();child.kill=()=>child.emit('close');
  child.got=[];child.stdin.on('data',d=>child.got.push(d));child.stdin.on('finish',()=>setImmediate(()=>child.emit('close')));
  return child;
}
function channel(){
  const socket=new EventTarget();
  socket.sent=[];socket.bufferedAmount=0;socket.closed=false;
  socket.send=data=>socket.sent.push(Buffer.from(data));
  socket.close=()=>{if(!socket.closed){socket.closed=true;socket.dispatchEvent(new Event('close'))}};
  socket.arrive=data=>socket.dispatchEvent(Object.assign(new Event('message'),{data}));
  return socket;
}
function computer(options={}){
  const spawned=[],sockets=[],said=[];
  const desktop=createDesktop({send:m=>said.push(m),connect:()=>{const s=channel();sockets.push(s);return s}},
    {platform:'linux',uid:1000,...options,spawnImpl:(command,argv,o)=>{
      const child=fake();spawned.push({command,argv,options:o,child});
      if(argv.includes(server))setImmediate(()=>child.stdout.write('{"op":"ready","socket":"/tmp/x/vnc.sock"}\n'));
      return child;
    }});
  return {desktop,spawned,sockets,said};
}

test('the desktop runs without privileges, outlives a view and ends with the computer',async()=>{
  const {desktop,spawned,sockets,said}=computer(),first=randomUUID(),second=randomUUID();
  desktop.frame({desktopId:'not an id',op:'open'});
  assert.equal(spawned.length,0);
  desktop.frame({desktopId:first,op:'open'});
  await until('channel',()=>sockets.length===1);
  sockets[0].dispatchEvent(new Event('open'));
  await until('relay',()=>spawned.length===2);
  for(const {command,argv,options} of spawned){
    assert.equal(command,'/usr/bin/sudo');
    assert.deepEqual(argv.slice(0,6),['-n','-u','#65534','-g','#65534','--']);
    assert.deepEqual(Object.keys(options.env).sort(),['LANG','PATH'],'nothing of the runner goes along');
  }
  assert.equal(spawned[1].argv.at(-1),'/tmp/x/vnc.sock');
  sockets[0].arrive(new Uint8Array([1,2,3]).buffer);
  await until('input',()=>Buffer.concat(spawned[1].child.got).equals(Buffer.from([1,2,3])));
  spawned[1].child.stdout.write(Buffer.from('screen'));
  await until('screen',()=>Buffer.concat(sockets[0].sent).toString()==='screen');

  desktop.frame({desktopId:randomUUID(),op:'close'});
  assert.equal(sockets[0].closed,false,'another view cannot close this one');
  desktop.frame({desktopId:first,op:'close'});
  assert.equal(sockets[0].closed,true);
  assert.equal(spawned[0].child.stdin.writableEnded,false,'the desktop stays');

  desktop.frame({desktopId:second,op:'open'});
  await until('second channel',()=>sockets.length===2);
  sockets[1].dispatchEvent(new Event('open'));
  await until('second relay',()=>spawned.length===3);
  assert.equal(spawned.filter(x=>x.argv.includes(server)).length,1,'the same desktop');
  sockets[1].arrive('text');
  assert.equal(sockets[1].closed,true,'only bytes of the screen protocol arrive here');

  desktop.close();
  assert.equal(spawned[0].child.stdin.writableEnded,true);
  await delay(10);
  assert.deepEqual(said,[]);
});

test('a desktop that cannot start is said so',async()=>{
  const broken=computer(),id=randomUUID();
  broken.desktop.frame({desktopId:id,op:'open'});
  broken.spawned[0].child.emit('error',Error('no python'));
  await until('error',()=>broken.said.length===1);
  assert.deepEqual(broken.said,[{desktopId:id,op:'error'}]);
  assert.equal(broken.sockets.length,0);
  broken.desktop.close();

  const other=computer({platform:'win32'});
  other.desktop.frame({desktopId:id,op:'open'});
  assert.equal(other.spawned.length,0);
  assert.deepEqual(other.said,[{desktopId:id,op:'error'}]);
});

const has=name=>process.platform==='linux'&&spawnSync('sh',['-c','command -v '+name]).status===0;
test('the helpers are valid Python',{skip:!has('python3')},()=>{
  for(const code of [server,relay])
    assert.equal(spawnSync('python3',['-c','import sys;compile(sys.stdin.read(),"helper","exec")'],{input:code}).status,0);
});

// The real server: needs what the desktop environment installs, and the unprivileged user.
const real=has('Xtigervnc')&&has('openbox')&&has('xauth')&&(process.getuid?.()===65534||has('sudo')&&spawnSync('sudo',['-n','-u','#65534','--','true']).status===0);
test('Linux real desktop: a private socket, no TCP port, a screen that answers',{skip:!real,timeout:60000},async t=>{
  const sockets=[],said=[];
  const desktop=createDesktop({send:m=>said.push(m),connect:()=>{const s=channel();sockets.push(s);return s}});
  t.after(()=>desktop.close());
  desktop.frame({desktopId:randomUUID(),op:'open'});
  await until('channel',()=>sockets.length===1||said.length);
  assert.deepEqual(said,[]);
  const socket=sockets[0],screen=()=>Buffer.concat(socket.sent);
  socket.dispatchEvent(new Event('open'));
  await until('greeting',()=>screen().length>=12);
  assert.match(screen().subarray(0,12).toString(),/^RFB 003\.008\n$/);
  socket.arrive(Buffer.from('RFB 003.008\n'));
  await until('security types',()=>screen().length>=14);
  assert.deepEqual([...screen().subarray(12,14)],[1,1],'no password: the socket itself is the protection');
  socket.arrive(Buffer.from([1]));
  await until('security result',()=>screen().length>=18);
  socket.arrive(Buffer.from([1]));
  await until('screen size',()=>screen().length>=42);
  assert.deepEqual([screen().readUInt16BE(18),screen().readUInt16BE(20)],[1280,800]);
  // The first keys of the owner reach the shell that has the keyboard: none is lost.
  const type=text=>{for(const c of text)for(const down of [1,0]){const key=Buffer.alloc(8);key[0]=4;key[1]=down;key.writeUInt32BE(c==='\n'?0xff0d:c.charCodeAt(0),4);socket.arrive(key)}};
  const mark='/tmp/oc-desk-typed-'+randomUUID();
  await delay(1500);
  type('touch '+mark+'\n');
  await until('typed',()=>existsSync(mark));
  type('rm '+mark+'\n');
  await until('removed',()=>!existsSync(mark));
  const probe=net.connect(5900+42,'127.0.0.1');
  const [refused]=await once(probe,'error');
  assert.equal(refused.code,'ECONNREFUSED');
});
