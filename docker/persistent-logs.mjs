/** PID1 wrapper around unmodified native CCR entrypoint. Persistent service streams,
 * size-bound generations; native Nginx/PM2 reopen only after rename. No request-body capture. */
import fs from "node:fs";
import path from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const MAX=32*1024*1024, KEEP=5;
const owner=10001;
function regular(file){try{const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw Error("Not a regular log");return s;}catch(e){if(e.code==="ENOENT")return null;throw e;}}
export function rotate(file,{max=MAX,keep=KEEP,reopen=()=>true,archiveOld=()=>true}={}){
 const s=regular(file);if(!s||s.size<max)return false;
 const prefix=path.basename(file)+".rotated-", dir=path.dirname(file);
 const moved=path.join(dir,prefix+new Date().toISOString().replace(/[:.]/g,"-")+"-"+process.hrtime.bigint());
 fs.renameSync(file,moved);
 if(!reopen()){if(!regular(file))fs.renameSync(moved,file);return false;}
 const files=fs.readdirSync(dir).filter(n=>n.startsWith(prefix)).sort().reverse();
 for(const n of files.slice(keep)){const p=path.join(dir,n);if(regular(p)&&archiveOld(p))fs.unlinkSync(p);}
 return true;
}
function privateDir(dir){
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const s=fs.lstatSync(dir);if(!s.isDirectory()||s.isSymbolicLink())throw Error("Unsafe log directory");
 fs.chmodSync(dir,0o700);if(process.getuid()===0)fs.chownSync(dir,owner,owner);
}
/** Evicted live rotations are compressed and integrity-checked before removal.
 * Only these rolling archives are capped; imported historical archives are never pruned. */
export function archiveRotation(file,dir,{ceiling=512*1024*1024}={}){
 const safeName=path.basename(file).replace(/[^a-zA-Z0-9._-]/g,"_"), kind=path.basename(path.dirname(file)).replace(/[^a-zA-Z0-9._-]/g,"_");
 const dest=path.join(dir,kind+"-"+safeName+".gz"), tmp=dest+".pending";
 const fd=fs.openSync(tmp,"wx",0o600);
 try{
   const compressed=spawnSync("gzip",["-c",file],{stdio:["ignore",fd,"ignore"],timeout:30000});
   if(compressed.status!==0)return false;
   fs.fsyncSync(fd);
   if(spawnSync("gzip",["-t",tmp],{stdio:"ignore",timeout:30000}).status!==0)return false;
   if(process.getuid()===0)fs.fchownSync(fd,owner,owner);
   if(fs.existsSync(dest))throw Error("Duplicate rotation archive");
   fs.renameSync(tmp,dest);
   const archive=fs.readdirSync(dir).filter(n=>n.endsWith(".gz")).map(n=>({file:path.join(dir,n),s:regular(path.join(dir,n))})).filter(x=>x.s).sort((a,b)=>a.s.mtimeMs-b.s.mtimeMs);
   let size=archive.reduce((v,a)=>v+a.s.size,0);
   for(const a of archive)if(size>ceiling&&a.file!==dest){fs.unlinkSync(a.file);size-=a.s.size;}
   return true;
 }finally{fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function append(file,buf,archiveOld){
 rotate(file,{archiveOld});
 const fd=fs.openSync(file,fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
 try{fs.fchmodSync(fd,0o600);fs.writeSync(fd,buf);if(process.getuid()===0)fs.fchownSync(fd,owner,owner);}finally{fs.closeSync(fd);}
}
export function main(){
 const data=process.env.CCR_DATA_DIR||"/data", logs=path.join(data,"logs"), nginx=path.join(logs,"nginx"), stream=path.join(logs,"docker-stream.log");
 privateDir(logs);privateDir(nginx);
 const archives=path.join(logs,"archive");privateDir(archives);
 const rotationArchive=path.join(archives,"rotations");privateDir(rotationArchive);
 const archiveOld=f=>archiveRotation(f,rotationArchive);
 const original="/var/log/nginx";
 if(fs.existsSync(original)){
   const s=fs.lstatSync(original);
   if(s.isSymbolicLink()){if(fs.readlinkSync(original)!==nginx)throw Error("Unexpected Nginx log link");}
   else{for(const n of fs.readdirSync(original)){const p=path.join(original,n);if(!["access.log","error.log"].includes(n)||regular(p)?.size!==0)throw Error("Image contains unexpected Nginx logs");fs.unlinkSync(p);}fs.rmdirSync(original);fs.symlinkSync(nginx,original);}
 }else fs.symlinkSync(nginx,original);
 const child=spawn("/usr/local/bin/ccr-docker-entrypoint",process.argv.slice(2),{stdio:["inherit","pipe","pipe"]});
 let failed=false;
 function capture(channel,buf){
   try{append(stream,Buffer.concat([Buffer.from(new Date().toISOString()+" "+channel+" "),buf]),archiveOld);}
   catch{failed=true;process.stderr.write("CCR durable stream write failed; stopping\n");child.kill("SIGTERM");}
   (channel==="stderr"?process.stderr:process.stdout).write(buf);
 }
 child.stdout.on("data",b=>capture("stdout",b)); child.stderr.on("data",b=>capture("stderr",b));
 for(const sig of ["SIGTERM","SIGINT","SIGHUP"])process.on(sig,()=>child.kill(sig));
 function nginxReopen(){try{const n=Number(fs.readFileSync("/run/nginx/nginx.pid","utf8"));if(!Number.isInteger(n)||n<=1)return false;process.kill(n,"SIGUSR1");return true;}catch{return false;}}
 function pm2Reopen(){try{
   const home=path.join(data,".pm2");if(!fs.lstatSync(path.join(home,"rpc.sock")).isSocket())return false;
   const cmd=process.getuid()===0?"/usr/bin/setpriv":"/app/node_modules/.bin/pm2";
   const args=process.getuid()===0?["--reuid=ccr","--regid=ccr","--init-groups","--","/app/node_modules/.bin/pm2","reloadLogs"]:["reloadLogs"];
   return spawnSync(cmd,args,{stdio:"ignore",env:{...process.env,HOME:data,PM2_HOME:home},timeout:5000}).status===0;
 }catch{return false;}}
 const timer=setInterval(()=>{
   try{
     for(const n of ["access.log","error.log"])rotate(path.join(nginx,n),{reopen:nginxReopen,archiveOld});
     const dir=path.join(data,".pm2","logs");
     if(fs.existsSync(dir))for(const n of fs.readdirSync(dir).filter(x=>/^ccr-(server|nginx)-(error|out)\.log$/.test(x)))rotate(path.join(dir,n),{reopen:pm2Reopen,archiveOld});
   }catch{process.stderr.write("CCR log rotation failed; existing files retained\n");}
 },1000);
 child.on("error",()=>{clearInterval(timer);process.exit(1);});
 child.on("close",(code,signal)=>{clearInterval(timer);process.exit(failed?1:(code??(signal==="SIGTERM"?0:1)));});
}
if(process.argv[1]===fileURLToPath(import.meta.url))main();
