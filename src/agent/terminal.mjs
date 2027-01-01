// A transient Linux PTY for an explicitly authorised, model-free computer card.
// The shell runs in a separate unprivileged UID/home, never as the credential-bearing runner.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const helper=String.raw`
import os, sys, json, base64, tempfile, shutil, pty, fcntl, termios, struct, select, signal, ctypes, time
# Reap detached/background descendants as well as the interactive shell.
ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)    # PR_SET_CHILD_SUBREAPER
home=tempfile.mkdtemp(prefix="oc-pty-")
pid=0
fd=None
stop=False
def stopping(*_):
 global stop
 stop=True
for sig in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):
 signal.signal(sig,stopping)
def emit(message):
 sys.stdout.write(json.dumps(message,separators=(",",":"))+"\n")
 sys.stdout.flush()
def resize(cols,rows):
 fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",rows,cols,0,0))
def descendants():
 parents={}
 for entry in os.scandir("/proc"):
  if not entry.name.isdigit():continue
  try:
   text=open(entry.path+"/stat").read()
   parents[int(entry.name)]=int(text[text.rfind(")")+2:].split()[1])
  except (OSError,ValueError,IndexError):pass
 seen={os.getpid()}
 while True:
  more={p for p,pp in parents.items() if pp in seen}-seen
  if not more:break
  seen.update(more)
 seen.discard(os.getpid())
 return seen
def reap():
 if pid:
  try:os.killpg(pid,signal.SIGHUP)
  except OSError:pass
 for _ in range(6):
  for child in descendants():
   try:os.kill(child,signal.SIGKILL)
   except OSError:pass
  try:
   while os.waitpid(-1,os.WNOHANG)[0]:pass
  except ChildProcessError:break
  time.sleep(.05)
try:
 first=json.loads(sys.stdin.readline(8192))
 if first.get("op")!="open":raise ValueError()
 pid,fd=pty.fork()
 if pid==0:
  for sig in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):signal.signal(sig,signal.SIG_DFL)
  os.chdir(home)
  os.execve("/bin/bash",["bash","--noprofile","--norc","-i"],{
    "HOME":home,"USER":"oc-terminal","LOGNAME":"oc-terminal",
    "PATH":"/usr/local/bin:/usr/bin:/bin","TERM":"xterm-256color","LANG":"C.UTF-8",
    "HISTFILE":"/dev/null","PS1":"oc-worker$ ","TMPDIR":home})
 resize(first["cols"],first["rows"])
 emit({"op":"opened"})
 buffer=b""
 while not stop:
  reads,_,_=select.select([fd,sys.stdin.fileno()],[],[],.5)
  if fd in reads:
   try:chunk=os.read(fd,4096)
   except OSError:break
   if not chunk:break
   emit({"op":"output","data":base64.b64encode(chunk).decode()})
  if sys.stdin.fileno() in reads:
   chunk=os.read(sys.stdin.fileno(),8192)
   if not chunk:break
   buffer+=chunk
   if len(buffer)>16384:raise ValueError()
   while b"\n" in buffer:
    line,buffer=buffer.split(b"\n",1)
    m=json.loads(line)
    if m["op"]=="close":stop=True;break
    if m["op"]=="resize":resize(m["cols"],m["rows"])
    elif m["op"]=="input":
     data=base64.b64decode(m["data"],validate=True)
     if len(data)>4096:raise ValueError()
     while data:data=data[os.write(fd,data):]
  if stop:break
 code=0
 try:
  for _ in range(10 if not stop else 1):
   child,status=os.waitpid(pid,os.WNOHANG)
   if child:
    raw=os.waitstatus_to_exitcode(status)
    code=max(0,min(255,raw if raw>=0 else 128-raw))
    break
   time.sleep(.025)
 except ChildProcessError:pass
 emit({"op":"exit","code":code})
except (OSError,ValueError,KeyError,TypeError,EOFError):
 try:emit({"op":"error"})
 except OSError:pass
finally:
 if fd is not None:
  try:os.close(fd)
  except OSError:pass
 reap()
 shutil.rmtree(home,ignore_errors=True)
`;

const dim=(v,min,max)=>Number.isInteger(v)&&v>=min&&v<=max;
function bytes(data){
  if(typeof data!=='string'||!data.length||data.length>8192||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))return false;
  const b=Buffer.from(data,'base64');
  return b.length<=4096&&b.toString('base64')===data;
}
export const eligibleTerminal=job=>job.terminalAllowed===true&&!job.prompt&&job.workspace?.mode==='none'&&
  ['public','synthetic'].includes(job.dataClass)&&!(job.inputFiles??[]).length&&!job.carry&&!job.carryArtifact&&!job.kit;
export function createPtyTerminal(send,{spawnImpl=spawn,platform=process.platform}={}){
  let active=null;
  // No application or runner credentials, no shell startup files and no inherited cwd.
  function close(){
    const a=active;if(!a)return;
    active=null;
    clearTimeout(a.timer);
    try{a.child.stdin.end(JSON.stringify({op:'close'})+'\n')}catch{}
    const kill=setTimeout(()=>{try{a.child.kill('SIGTERM')}catch{}},1000);kill.unref();
    const hard=setTimeout(()=>{try{a.child.kill('SIGKILL')}catch{}},3000);hard.unref();
    a.child.once('close',()=>{clearTimeout(kill);clearTimeout(hard)});
  }
  function frame(m){
    if(!m||typeof m!=='object'||typeof m.terminalId!=='string'||!/^[a-f0-9-]{36}$/.test(m.terminalId))return;
    if(m.op==='open'){
      if(active||platform!=='linux'||!dim(m.cols,10,500)||!dim(m.rows,2,200)){send({terminalId:m.terminalId,op:'error'});return}
      const uid=process.getuid?.();
      // Never fall back to executing as the runner if privilege drop is unavailable.
      const pyArgs=['-I','-u','-c',helper],isolated=uid===65534;
      const child=spawnImpl(isolated?'/usr/bin/python3':'/usr/bin/sudo',
        isolated?pyArgs:['-n','-u','#65534','-g','#65534','--','/usr/bin/python3',...pyArgs],
        {cwd:'/tmp',env:{PATH:'/usr/sbin:/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore']});
      const a={id:m.terminalId,child,timer:setTimeout(()=>{if(active===a){send({terminalId:a.id,op:'error'});close()}},30*60_000),opened:false};
      a.timer.unref();active=a;
      const lines=createInterface({input:child.stdout,crlfDelay:Infinity,terminal:false});
      lines.on('line',line=>{
        if(active!==a)return;
        if(Buffer.byteLength(line)>8192){close();return}
        let v;try{v=JSON.parse(line)}catch{close();return}
        if(v.op==='opened'&&!a.opened)a.opened=true;
        else if(v.op==='output'&&a.opened&&bytes(v.data)){}
        else if(v.op==='exit'&&dim(v.code,0,255)){}
        else if(v.op==='error'){}
        else {close();return}
        if(!send({terminalId:a.id,...v})){close();return}
        if(v.op==='exit'||v.op==='error')close();
      });
      child.stdin.on('error',()=>{if(active===a)close()});
      child.on('error',()=>{if(active===a){send({terminalId:a.id,op:'error'});close()}});
      child.on('close',()=>{if(active===a){send({terminalId:a.id,op:'error'});close()}});
      child.stdin.write(JSON.stringify({op:'open',cols:m.cols,rows:m.rows})+'\n');return;
    }
    const a=active;if(!a||a.id!==m.terminalId)return;
    if(m.op==='close'){close();return}
    if(!a.opened||!(m.op==='input'&&bytes(m.data)||m.op==='resize'&&dim(m.cols,10,500)&&dim(m.rows,2,200))||
      a.child.stdin.writableLength>65536){close();return}
    const payload=m.op==='input'?{op:'input',data:m.data}:{op:'resize',cols:m.cols,rows:m.rows};
    a.child.stdin.write(JSON.stringify(payload)+'\n');
  }
  return {frame,close};
}
