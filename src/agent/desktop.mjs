// The desktop of an owner computer, for a model-free card that asked for one. The X server, the window manager and
// everything opened on it run as an unprivileged user in a scratch home, never as the credential-bearing runner.
// The server listens on a private Unix socket only: no TCP port, nothing to reach from outside. The screen travels on
// its own outbound channel while the owner watches; closing it leaves the desktop running until the computer ends.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {eligibleTerminal} from './terminal.mjs';

export const server=String.raw`
import os, sys, json, shutil, tempfile, subprocess, signal, socket, select, secrets, ctypes, time
ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)    # PR_SET_CHILD_SUBREAPER
home=tempfile.mkdtemp(prefix="oc-desk-")
stop=False
def stopping(*_):
 global stop
 stop=True
for sig in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT):
 signal.signal(sig,stopping)
def emit(message):
 sys.stdout.write(json.dumps(message,separators=(",",":"))+"\n")
 sys.stdout.flush()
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
# The first key makes the server change keyboards, and programs that run by then miss what follows it. So Shift is
# pressed once, through the screen protocol, before any of them starts.
def wake(path):
 with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
  s.settimeout(5)
  s.connect(path)
  def read(n):
   data=b""
   while len(data)<n:
    part=s.recv(n-len(data))
    if not part:raise OSError("closed")
    data+=part
   return data
  s.sendall(read(12))
  read(read(1)[0])
  s.sendall(b"\x01")
  read(4)
  s.sendall(b"\x01")
  read(int.from_bytes(read(24)[20:],"big"))
  for down in (1,0):s.sendall(bytes((4,down,0,0))+(0xffe1).to_bytes(4,"big"))
  time.sleep(.3)
def reap():
 for _ in range(6):
  for child in descendants():
   try:os.kill(child,signal.SIGKILL)
   except OSError:pass
  try:
   while os.waitpid(-1,os.WNOHANG)[0]:pass
  except ChildProcessError:break
  time.sleep(.05)
try:
 display=":42"
 auth=home+"/.Xauthority"
 listening=home+"/vnc.sock"
 os.mkdir(home+"/run",0o700)
 env={"HOME":home,"USER":"oc-desktop","LOGNAME":"oc-desktop","PATH":"/usr/local/bin:/usr/bin:/bin",
   "LANG":"C.UTF-8","TERM":"xterm-256color","SHELL":"/bin/bash","DISPLAY":display,"XAUTHORITY":auth,
   "XDG_RUNTIME_DIR":home+"/run","TMPDIR":home}
 def start(argv):
  return subprocess.Popen(argv,cwd=home,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 binary=shutil.which("Xtigervnc") or shutil.which("Xvnc")
 if not binary:raise OSError("no server")
 subprocess.run(["xauth","-f",auth,"add",display,".",secrets.token_hex(16)],env=env,check=True,
   stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10)
 x=start([binary,display,"-auth",auth,"-geometry","1280x800","-depth","24","-FrameRate","15","-nolisten","tcp",
   "-rfbport","-1","-rfbunixpath",listening,"-rfbunixmode","0600","-SecurityTypes","None","-SendCutText=0"])
 for _ in range(100):
  if stop or x.poll() is not None:break
  try:
   wake(listening)
   break
  except OSError:time.sleep(.1)
 else:raise OSError("not listening")
 if x.poll() is not None:raise OSError("server ended")
 start((["dbus-run-session","--"] if shutil.which("dbus-run-session") else [])+["openbox"])
 # The terminal starts once the window manager is there, so that it is managed and has the keyboard.
 for _ in range(100):
  if stop:break
  if not shutil.which("xprop"):
   time.sleep(2)
   break
  if b"window id" in subprocess.run(["xprop","-root","_NET_SUPPORTING_WM_CHECK"],env=env,stdin=subprocess.DEVNULL,capture_output=True,timeout=5).stdout:break
  time.sleep(.1)
 if shutil.which("xterm"):start(["xterm","-geometry","110x32+40+40"])
 emit({"op":"ready","socket":listening})
 while not stop and x.poll() is None:
  reads,_,_=select.select([sys.stdin.fileno()],[],[],.5)
  if reads and not os.read(sys.stdin.fileno(),4096):break
except (OSError,ValueError,subprocess.SubprocessError):
 try:emit({"op":"error"})
 except OSError:pass
finally:
 reap()
 shutil.rmtree(home,ignore_errors=True)
`;

// One per attachment. The socket belongs to the desktop user, so the runner reads the screen through this pipe.
export const relay=String.raw`
import os, sys, socket, threading
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
s.connect(sys.argv[1])
def screen():
 try:
  while True:
   data=s.recv(65536)
   if not data:break
   while data:data=data[os.write(1,data):]
 except OSError:pass
 os._exit(0)
threading.Thread(target=screen,daemon=True).start()
while True:
 data=os.read(0,65536)
 if not data:break
 s.sendall(data)
`;

export const eligibleDesktop=job=>job.desktopAllowed===true&&eligibleTerminal(job);
const inputFrame=64*1024,inputQueue=256*1024,screenQueue=1024*1024;

export function createDesktop({send,connect},{spawnImpl=spawn,platform=process.platform,uid=process.getuid?.()}={}){
  let desk=null,view=null;
  // The same privilege drop as the terminal. Without it nothing starts.
  function python(code,args,stdio){
    const isolated=uid===65534,argv=['-I','-u','-c',code,...args];
    return spawnImpl(isolated?'/usr/bin/python3':'/usr/bin/sudo',
      isolated?argv:['-n','-u','#65534','-g','#65534','--','/usr/bin/python3',...argv],
      {cwd:'/tmp',env:{PATH:'/usr/sbin:/usr/bin:/bin',LANG:'C.UTF-8'},stdio});
  }
  function end(child){
    try{child.stdin.end()}catch{}
    const kill=setTimeout(()=>{try{child.kill('SIGTERM')}catch{}},2000);kill.unref();
    const hard=setTimeout(()=>{try{child.kill('SIGKILL')}catch{}},5000);hard.unref();
    child.once('close',()=>{clearTimeout(kill);clearTimeout(hard)});
  }
  /** The desktop starts with the first look at it and then lives as long as the computer. */
  function desktop(){
    if(desk)return desk;
    const child=python(server,[],['pipe','pipe','ignore']),d={child};
    d.ready=new Promise((resolve,reject)=>{
      const gone=()=>{if(desk===d){desk=null;detach(true)}reject(new Error('desktop unavailable'))};
      createInterface({input:child.stdout,crlfDelay:Infinity,terminal:false}).on('line',line=>{
        let v;try{v=JSON.parse(line)}catch{return}
        if(v.op==='ready'&&typeof v.socket==='string')resolve(v.socket);
        else if(v.op==='error')gone();
      });
      child.stdin.on('error',()=>{});
      child.on('error',gone);
      child.on('close',gone);
    });
    d.ready.catch(()=>{});
    desk=d;return d;
  }
  /** Drops the current look at the screen. The desktop and what runs on it stay. */
  function detach(failed=false){
    const v=view;if(!v)return;
    view=null;
    clearTimeout(v.wait);
    if(v.child)end(v.child);
    try{v.socket?.close(1000)}catch{}
    if(failed)send({desktopId:v.id,op:'error'});
  }
  async function attach(id){
    const v={id,child:null,socket:null,wait:null};
    view=v;
    let path;
    try{path=await desktop().ready}catch{if(view===v)detach(true);return}
    if(view!==v)return;
    try{
      const socket=connect(id);
      v.socket=socket;
      const over=()=>{if(view===v)detach()};
      socket.addEventListener('close',over);
      socket.addEventListener('error',over);
      socket.addEventListener('open',()=>{
        if(view!==v)return;
        const child=python(relay,[path],['pipe','pipe','ignore']);
        v.child=child;
        child.stdin.on('error',over);
        child.on('error',over);
        child.on('close',over);
        // A slow line stops the reading, which stops the server: nothing piles up here.
        const drain=()=>{
          if(view!==v)return;
          if(socket.bufferedAmount>screenQueue/4){v.wait=setTimeout(drain,20);return}
          child.stdout.resume();
        };
        child.stdout.on('data',chunk=>{
          if(view!==v)return;
          try{socket.send(chunk)}catch{return over()}
          if(socket.bufferedAmount>screenQueue){child.stdout.pause();v.wait=setTimeout(drain,20)}
        });
      });
      socket.addEventListener('message',event=>{
        if(view!==v)return;
        const data=event.data;
        if(!v.child||typeof data==='string'||data.byteLength>inputFrame||v.child.stdin.writableLength>inputQueue)return over();
        v.child.stdin.write(Buffer.from(data));
      });
    }catch{if(view===v)detach(true)}
  }
  function frame(m){
    if(!m||typeof m!=='object'||typeof m.desktopId!=='string'||!/^[a-f0-9-]{36}$/.test(m.desktopId))return;
    if(m.op==='close'){if(view?.id===m.desktopId)detach();return}
    if(m.op!=='open')return;
    if(platform!=='linux'){send({desktopId:m.desktopId,op:'error'});return}
    detach();
    void attach(m.desktopId);
  }
  /** The computer ends: the desktop goes with it. */
  function close(){
    detach();
    const d=desk;if(!d)return;
    desk=null;end(d.child);
  }
  return {frame,detach:()=>detach(),close};
}
