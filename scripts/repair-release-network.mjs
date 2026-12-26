/** Preserve the original CCR network edge after the one-copy migration. */
import {createHash} from "node:crypto";
import path from "node:path";
const prefix="claude-code-router";
const aliases=["ccr","claude-code-router"];
const sha=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const need=(v,msg)=>{if(!v)throw Error(msg);};
const name=c=>c.Name.replace(/^\//,"");
const vol=c=>c?.Mounts?.length===1&&c.Mounts[0].Destination==="/data"&&c.Mounts[0].Type==="volume"?c.Mounts[0].Name:null;
const env=c=>Object.fromEntries((c.Config?.Env??[]).map(x=>{const i=x.indexOf("=");return [x.slice(0,i),x.slice(i+1)];}));
const emptyWork=a=>a&&Object.keys(a).length===13&&Object.values(a).every(x=>Number.isInteger(x)&&x===0);
const sorted=x=>(x??[]).slice().sort();
function ipInt(s){const a=s.split(".").map(Number);need(a.length===4&&a.every(x=>Number.isInteger(x)&&x>=0&&x<=255),"Invalid IPv4");return a.reduce((x,v)=>(x*256+v)>>>0,0);}
function contains(subnet,ip){try{const [base,bits]=subnet.split("/");const n=Number(bits);return Number.isInteger(n)&&n>=1&&n<=30&&(ipInt(base)>>>32-n)===(ipInt(ip)>>>32-n);}catch{return false;}}

export function networkRepairPlan({rows,state,net,relays,activity,connections,external,keysAvailable}){
 const active=rows.filter(c=>c.State?.Running),current=rows.find(c=>c.Id===state?.new_id),ingress=rows.find(c=>c.Id===state?.ingress_id),old=rows.find(c=>c.Id===state?.old_id),blockers=[];
 const network=current?.HostConfig?.NetworkMode, currentNet=current?.NetworkSettings?.Networks?.[network], originalNet=ingress?.NetworkSettings?.Networks?.[network];
 const desired=relays?.desired, previous=currentNet?.IPAddress;
 if(state?.phase!=="legacy-migrated"||active.length!==1||current?.Id!==active[0]?.Id||current?.Image!==state?.new_image||name(current??{Name:""})!==prefix+"-blue"||vol(current)!==state?.volume||current.State.Health?.Status!=="healthy")blockers.push("Exact healthy migrated blue must be sole active CCR");
 if(!old||old.State.Running||old.Image!==state?.old_image||!ingress||ingress.State.Running||ingress.Image!==state?.ingress_image||JSON.stringify(sorted(originalNet?.Aliases))!==JSON.stringify(aliases))blockers.push("Exact old green/ingress rollback identities or aliases differ");
 if(!relays?.valid||!desired||!network||network!==net?.Name||net?.Driver!=="bridge"||!net.IPAM?.Config?.some(x=>contains(x.Subnet,desired)&&x.Gateway!==desired))blockers.push("Existing three relay IPs or bridge subnet differ");
 if(Object.values(net?.Containers??{}).some(e=>e.IPv4Address?.split("/")[0]===desired))blockers.push("Reserved old edge IP is already occupied");
 if(!previous||previous===desired||Object.keys(currentNet?.IPAMConfig??{}).length||sorted(currentNet?.Aliases).length)blockers.push("Unexpected current endpoint; refuse network repair");
 if(!emptyWork(activity)||connections!==0)blockers.push("Active request/task/client or incomplete drain audit");
 if(!keysAvailable||external?.local!==state?.external?.local||external?.tailscale!==state?.external?.tailscale||external?.relay!==state?.external?.relay)blockers.push("Existing verification keys/catalogue baseline missing");
 const plan={action:"repair-network",current:current?{id:current.Id,image:current.Image,volume:vol(current)}:null,network,previous,desired,aliases,
   ingress_id:ingress?.Id,old_id:old?.Id,relay_ids:relays?.ids,activity,connections,external,blockers,ready:blockers.length===0};
 return {...plan,confirm:sha(plan)};
}
export function executeNetworkRepair(r,{plan,current,state,key,writeState,audit,socketCheck,verifyExternal,verifyInternal,networkProof}){
 need(plan.ready,"Network repair plan blocked");
 need(socketCheck(false)===0&&emptyWork(audit()),"Activity changed before stop; no repair");
 let stopped=false,disconnected=false,connected=false;
 try{
   r.stop(current.Id);stopped=true;r.ensureNone();
   need(socketCheck(true)===0,"Connections remain after admission closed");
   r.disconnectNetwork(plan.network,current.Id);disconnected=true;
   r.connectNetwork(plan.network,current.Id,plan.desired,plan.aliases);connected=true;
   r.start(current.Id);r.verify(current.Id,key,true);
   const endpoint=networkProof();
   need(endpoint.ip===plan.desired&&JSON.stringify(sorted(endpoint.aliases))===JSON.stringify(plan.aliases),"Live fixed address or aliases differ");
   const external=verifyExternal();
   need(external.local===plan.external.local&&external.tailscale===plan.external.tailscale&&external.relay===plan.external.relay,"Public/relay catalogue differs");
   const internal=verifyInternal();
   need(internal.ordinary>0&&internal.opencodeCatalog>0&&internal.jcodeCatalog>0&&internal.opencodeUpstream>0&&internal.jcodeUpstream>0&&internal.aliases===true,"Internal relay verification failed");
   const result={...state,network_repair:{network:plan.network,ip:plan.desired,aliases:plan.aliases,previous:plan.previous,internal},external};
   writeState(result);return result;
 }catch(error){
   if(stopped||!r.get(current.Id).State.Running){
     if(r.get(current.Id).State.Running)r.stop(current.Id);
     const attached=r.get(current.Id).NetworkSettings?.Networks?.[plan.network];
     if(disconnected||connected||!attached||attached.IPAMConfig?.IPv4Address){
       if(attached)r.disconnectNetwork(plan.network,current.Id);
       r.connectNetwork(plan.network,current.Id,null,[]);
     }
     r.ensureNone();r.start(current.Id);r.verify(current.Id,key,true);verifyExternal();
   }
   throw error;
 }
}
export function repairChecks(run,root){
 const docker=(...a)=>run("docker",a), cb=path.resolve(root,"../../ORCHESTRA/company-brain");
 const get=n=>JSON.parse(docker("inspect",n))[0];
 function discover(){
   const names=docker("ps","--format","{{.Names}}").trim().split(/\r?\n/);
   const select=regex=>{const a=names.filter(x=>regex.test(x));need(a.length===1,"Expected one existing relay per harness");return get(a[0]);};
   const ordinary=select(/^company-brain-ordinary-provider-relay-(blue|green)$/),oc=select(/^company-brain-opencode-relay-(blue|green)$/),jc=select(/^company-brain-jcode-relay-(blue|green)$/);
   const m=ordinary.Config.Cmd?.join(" ").match(/TCP4:(\d+\.\d+\.\d+\.\d+):8080(?:,|$)/);
   const a=env(oc),b=env(jc),desired=m?.[1];
   const valid=Boolean(desired&&a.MODEL_GATEWAY_UPSTREAM_IP===desired&&b.MODEL_GATEWAY_UPSTREAM_IP===desired&&a.MODEL_GATEWAY_UPSTREAM_PORT==="8080"&&b.MODEL_GATEWAY_UPSTREAM_PORT==="8080");
   return {desired,valid,ids:[ordinary.Id,oc.Id,jc.Id],ordinary,oc,jc};
 }
 const socketSource=c=>{const m=c.Mounts?.find(m=>m.Destination==="/relay"&&m.Type==="bind");need(m?.Source?.startsWith(cb+path.sep+".runtime"+path.sep),"Unexpected relay socket location");return path.join(m.Source,"router.sock");};
 function verifyInternal(relays,keys){
   const code=`import os,socket,http.client,json,sys
s=socket.socket(socket.AF_UNIX);s.settimeout(5);os.chdir(os.path.dirname(sys.argv[1]));s.connect(os.path.basename(sys.argv[1]))
key=os.environ.get('CCR_VERIFY_KEY','')
h='GET /v1/models HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n'+('Authorization: Bearer '+key+'\\r\\n' if key else '')+'\\r\\n'
s.sendall(h.encode());r=http.client.HTTPResponse(s);r.begin();assert r.status==200;print(len(json.loads(r.read())['data']));s.close()`;
   const sock=(c,key)=>Number(run("python3",["-c",code,socketSource(c)],{CCR_VERIFY_KEY:key??""}).trim());
   const directCode="import os,urllib.request,json; req=urllib.request.Request('http://'+os.environ['CCR_VERIFY_IP']+':8080/v1/models',headers={'Authorization':'Bearer '+os.environ['CCR_VERIFY_KEY'],'Connection':'close'});r=urllib.request.urlopen(req,timeout=5);print(len(json.load(r)['data']))";
   const direct=(c,key)=>Number(run("docker",["exec","--env","CCR_VERIFY_IP","--env","CCR_VERIFY_KEY",c.Id,"python3","-c",directCode],{CCR_VERIFY_IP:relays.desired,CCR_VERIFY_KEY:key}).trim());
   const dnsCode="import socket,os; expected=os.environ['CCR_VERIFY_IP']; print('true' if all(socket.gethostbyname(h)==expected for h in ('ccr','claude-code-router')) else 'false')";
   const dns=run("docker",["exec","--env","CCR_VERIFY_IP",relays.jc.Id,"python3","-c",dnsCode],{CCR_VERIFY_IP:relays.desired}).trim()==="true";
   return {ordinary:sock(relays.ordinary,keys.ordinary),opencodeCatalog:sock(relays.oc),jcodeCatalog:sock(relays.jc),opencodeUpstream:direct(relays.oc,keys.opencode),jcodeUpstream:direct(relays.jc,keys.jcode),aliases:dns};
 }
 return {discover,verifyInternal,network:n=>JSON.parse(docker("network","inspect",n))[0],
   proof:(id,n)=>{const c=get(id),x=c.NetworkSettings.Networks[n];return {ip:x.IPAddress,aliases:x.Aliases};}};
}
