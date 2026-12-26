/** Exact first migration from the old CCR ingress. No model calls, no secret files. */
import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
const PREFIX="claude-code-router";
const NAMES=[PREFIX,PREFIX+"-green-463bbf94",PREFIX+"-green-bd60603d",PREFIX+"-green-20261218-105637"].sort();
const EXPECTED=["CCR_DOCKER_SYNC_PUBLIC_ENDPOINT","CCR_GATEWAY_CORE_PORT","CCR_NO_GATEWAY","CCR_PUBLIC_BASE_URL","CCR_WEB_ALLOWED_ORIGINS","CCR_WEB_AUTH_TOKEN","CCR_WEB_AUTH_TOKEN_QUERY"].sort();
const BASE="463bbf94a1cd8aea02e289dc5b32bc534b1a2328";
const FIX="a91db9ab3b47d410d4ddd2ba99d19d9985aaa57a";
const CANDIDATE="sha256:2ac4c3a7fe0df938062fab87bc04c730704b8ac914610c1b5929e2017c59d11d";
const INGRESS_PATH="/etc/nginx/conf.d/00-ccr-green-traffic.conf";
const sha=x=>createHash("sha256").update(typeof x==="string"||Buffer.isBuffer(x)?x:JSON.stringify(x)).digest("hex");
const need=(v,msg)=>{if(!v)throw Error(msg);};
const name=c=>c.Name.replace(/^\//,"");
const vol=c=>c?.Mounts?.length===1&&c.Mounts[0].Type==="volume"&&c.Mounts[0].Destination==="/data"&&c.Mounts[0].RW?c.Mounts[0].Name:null;
const same=(a,b)=>typeof a==="string"&&typeof b==="string"&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const envRecord=values=>Object.fromEntries((values??[]).map(x=>{const i=x.indexOf("=");return [x.slice(0,i),x.slice(i+1)];}));
export const overrides=(c,image)=>Object.fromEntries(Object.entries(envRecord(c.Config?.Env)).filter(([k,v])=>envRecord(image.Config?.Env)[k]!==v));
const identity=c=>({name:name(c),id:c.Id,image:c.Image,volume:vol(c),network:c.HostConfig?.NetworkMode,bindings:c.HostConfig?.PortBindings});
const ACTIVITY=["requestPending","appSockets","admissionPending","rawPending","swarmTasks","swarmRuns","t3Runs","t3Attempts","t3Sessions","t3Requests","t3Turns","t3Workflows","legacyClients"].sort();
const terminalActivity=a=>a&&JSON.stringify(Object.keys(a).sort())===JSON.stringify(ACTIVITY)&&Object.values(a).every(x=>Number.isInteger(x)&&x===0);
function binding(c,port){
  const b=c?.HostConfig?.PortBindings;
  return b&&Object.keys(b).length===1&&b["8080/tcp"]?.length===1&&b["8080/tcp"][0].HostPort===String(port);
}

export function migrationPlan({rows,images,receipt,slot,activity,connections,ingressEvidence,externalEvidence,verifyKeyAvailable,envSource="live",centralEnv={}}){
  const active=rows.filter(c=>c.State?.Running), blockers=[];
  const old=active.find(c=>name(c)===PREFIX+"-green-463bbf94"), ingress=active.find(c=>name(c)===PREFIX);
  const stale=active.filter(c=>[PREFIX+"-green-bd60603d",PREFIX+"-green-20261218-105637"].includes(name(c)));
  if(JSON.stringify(active.map(name).sort())!==JSON.stringify(NAMES))blockers.push("Exact four audited legacy containers required; no others may be stopped");
  if(slot!=="blue"||rows.some(c=>name(c)===PREFIX+"-blue"))blockers.push("Initial target must be an absent canonical blue slot");
  const oldImage=old?images[old.Image]:null, candidate=images[receipt?.image], labels=candidate?.Config?.Labels??{};
  if(receipt?.base!==BASE||receipt?.patch!==FIX||receipt?.image!==CANDIDATE||candidate?.Id!==CANDIDATE||
    labels["ccr.release.base"]!==BASE||labels["ccr.release.patch"]!==FIX||labels["org.opencontainers.image.revision"]!==receipt?.candidate||
    labels["ccr.gateway.revision"]!==receipt?.gateway||receipt?.verification?.artifact_wire_regression!=="10/10"||
    !receipt?.verification?.source_exact_diff||!receipt?.verification?.built_bundle_contains_fix)blockers.push("Exact immutable prepared image/source proof missing");
  if(!old||oldImage?.Config?.Labels?.["org.opencontainers.image.revision"]!==BASE||!vol(old)||!binding(old,32769)||old.State.Health?.Status!=="healthy")blockers.push("Serving green identity/volume/binding/health differs");
  if(!ingress||!binding(ingress,3458)||ingress.State.Health?.Status!=="healthy"||ingress.HostConfig.NetworkMode!==old?.HostConfig.NetworkMode||
    !ingressEvidence?.valid||ingressEvidence.target!==name(old??{Name:""})+":8080")blockers.push("Original ingress identity/config/route differs");
  if(stale.length!==2||stale.some(c=>!vol(c)||c.HostConfig.NetworkMode!==old?.HostConfig.NetworkMode))blockers.push("Historical rollback containers differ");
  const existing=old&&oldImage?overrides(old,oldImage):{},keys=Object.keys(existing).sort();
  if(JSON.stringify(keys)!==JSON.stringify(EXPECTED))blockers.push("Live environment override composition differs");
  const missing=envSource==="file"?keys.filter(k=>!same(existing[k],centralEnv[k])):[];
  if(!["live","file"].includes(envSource)||missing.length)blockers.push("Environment source missing or drifted: "+missing.join(", "));
  if(!verifyKeyAvailable)blockers.push("Existing private CCR verification key missing");
  if(connections!==0)blockers.push("CCR host connections are active or cannot be checked");
  if(!terminalActivity(activity))blockers.push("Active request/task/client or incomplete activity audit");
  if(!externalEvidence?.local||externalEvidence.local!==externalEvidence.tailscale||externalEvidence.local!==externalEvidence.relay)blockers.push("Current local/Tailscale/relay catalogue baseline differs or unavailable");
  const plan={action:"migrate",slot,active:active.map(identity).sort((a,b)=>a.name.localeCompare(b.name)),
    serving:old?identity(old):null,ingress:ingress?identity(ingress):null,stale:stale.map(identity).sort((a,b)=>a.name.localeCompare(b.name)),
    ingress_sha256:ingressEvidence?.sha256??null,override_names:keys,env_source:envSource,missing_env:missing,
    candidate:receipt?.image??null,activity,connections,external:externalEvidence,blockers,ready:blockers.length===0};
  return {...plan,confirm:sha(plan)};
}

/** No new service is started until all audited legacy applications are stopped.
 * Rollback is the exact original pair; historical non-serving copies stay stopped. */
export function executeMigration(r,{plan,old,ingress,stale,overrides:env,key,writeState,audit,verifyExternal,socketCheck=()=>r.connections()}){
  need(plan.ready,"Migration plan blocked");
  let nextId=null,ingressStopped=false,oldStopped=false,stoppedStale=[];
  const source={...old,HostConfig:{...old.HostConfig,PortBindings:ingress.HostConfig.PortBindings}};
  need(socketCheck(false)===0&&terminalActivity(audit()),"Activity changed before stop; no migration");
  try{
    // Close stable admission first; its exact config and volume remain untouched.
    r.stop(ingress.Id);ingressStopped=true;
    need(socketCheck(true)===0&&terminalActivity(audit(true)),"Task or request appeared after admission closed");
    for(const c of stale){r.stop(c.Id);stoppedStale.push(c.Id);}
    need(socketCheck(true)===0&&terminalActivity(audit(true)),"Serving activity changed; no candidate launch");
    r.stop(old.Id);oldStopped=true;r.ensureNone();
    nextId=r.launch({source,slot:plan.slot,image:plan.candidate,overrides:env,publicPort:false,operationId:plan.confirm});
    r.verify(nextId,key,false);
    r.stop(nextId);r.remove(nextId);nextId=null;r.ensureNone();
    nextId=r.launch({source,slot:plan.slot,image:plan.candidate,overrides:env,publicPort:true,operationId:plan.confirm});
    r.verify(nextId,key,true);
    const external=verifyExternal();
    need(external.local===plan.external.local&&external.tailscale===plan.external.tailscale&&external.relay===plan.external.relay,"Public/relay catalogue changed after migration");
    need(r.active().length===1&&r.active()[0].Id===nextId,"Exactly one new serving CCR required");
    const result={phase:"legacy-migrated",new_id:nextId,new_image:plan.candidate,old_id:old.Id,old_image:old.Image,
      ingress_id:ingress.Id,ingress_image:ingress.Image,ingress_sha256:plan.ingress_sha256,stale_ids:stoppedStale,
      volume:vol(old),slot:plan.slot,external};
    writeState(result);return result;
  }catch(error){
    const c=r.all().find(x=>x.Image===plan.candidate&&(nextId?x.Id===nextId:name(x)===PREFIX+"-"+plan.slot&&x.Config?.Labels?.["ccr.release.operation"]===plan.confirm));
    if(c){if(c.State.Running)r.stop(c.Id);r.remove(c.Id);}
    // No candidate may be live when restoring the original green + ingress.
    // If a task arrived before old green was stopped, leave it running.
    if(oldStopped||!r.get(old.Id).State.Running)r.startLegacy(old.Id,[old.Id,ingress.Id,...stale.map(x=>x.Id)]);
    if(ingressStopped||!r.get(ingress.Id).State.Running)r.startLegacy(ingress.Id,[old.Id,ingress.Id,...stale.map(x=>x.Id)]);
    r.verify(old.Id,key,true);
    const restored=verifyExternal();
    need(restored.local===plan.external.local&&restored.tailscale===plan.external.tailscale&&restored.relay===plan.external.relay,"Original ingress restoration catalogue differs");
    throw error;
  }
}

export function legacyRollbackPlan({rows,state,activity,connections,externalEvidence,ingressEvidence,verifyKeyAvailable,slot}){
  const active=rows.filter(c=>c.State?.Running), blockers=[];
  const current=rows.find(c=>c.Id===state?.new_id),old=rows.find(c=>c.Id===state?.old_id),ingress=rows.find(c=>c.Id===state?.ingress_id);
  if(slot!=="green"||state?.phase!=="legacy-migrated"||active.length!==1||current?.Id!==active[0]?.Id||current?.Image!==state?.new_image||!binding(current,3458))blockers.push("Exact migrated blue slot must be the only running CCR");
  if(!old||old.State.Running||old.Image!==state?.old_image||vol(old)!==state?.volume||vol(current)!==state?.volume||
    !ingress||ingress.State.Running||ingress.Image!==state?.ingress_image||!binding(ingress,3458)||ingressEvidence?.sha256!==state?.ingress_sha256)blockers.push("Preserved legacy source/ingress identity, volume or configuration differs");
  if((state?.stale_ids??[]).some(id=>!rows.some(c=>c.Id===id&&!c.State.Running)))blockers.push("Preserved stale slot identity differs");
  if(state?.network_repair){
    const edge=current?.NetworkSettings?.Networks?.[state.network_repair.network];
    if(edge?.IPAddress!==state.network_repair.ip||JSON.stringify((edge?.Aliases??[]).slice().sort())!==JSON.stringify(state.network_repair.aliases.slice().sort()))
      blockers.push("Preserved stable network edge differs");
  }
  if(!terminalActivity(activity)||connections!==0)blockers.push("Active request/task/client or incomplete audit");
  if(!verifyKeyAvailable||!externalEvidence?.local||externalEvidence.local!==state?.external?.local||externalEvidence.tailscale!==state?.external?.tailscale||externalEvidence.relay!==state?.external?.relay)blockers.push("Public catalogue baseline differs or verification key missing");
  const plan={action:"legacy-rollback",slot,current:current?identity(current):null,old:old?identity(old):null,ingress:ingress?identity(ingress):null,
    ingress_sha256:ingressEvidence?.sha256??null,activity,connections,external:externalEvidence,blockers,ready:blockers.length===0};
  return {...plan,confirm:sha(plan)};
}
export function executeLegacyRollback(r,{plan,current,old,ingress,state,key,audit,socketCheck,verifyExternal,writeState,networkProof,verifyInternal}){
  need(plan.ready,"Legacy rollback plan blocked");
  need(socketCheck(false)===0&&terminalActivity(audit()),"Activity changed before rollback stop");
  const edge=state.network_repair; let networkTouched=false;
  try{
    r.stop(current.Id);r.ensureNone();
    need(socketCheck(true)===0,"Connections remain after closing admission");
    if(edge){
      networkTouched=true;
      r.disconnectNetwork(edge.network,current.Id);
      r.disconnectNetwork(edge.network,ingress.Id);
      r.connectNetwork(edge.network,ingress.Id,edge.ip,edge.aliases);
    }
    r.startLegacy(old.Id,[old.Id,ingress.Id]);r.startLegacy(ingress.Id,[old.Id,ingress.Id]);
    r.verify(old.Id,key,true);
    const external=verifyExternal();
    need(external.local===plan.external.local&&external.tailscale===plan.external.tailscale&&external.relay===plan.external.relay,"Restored legacy catalogue differs");
    if(edge){
      const proof=networkProof(ingress.Id);
      need(proof.ip===edge.ip&&JSON.stringify(proof.aliases.slice().sort())===JSON.stringify(edge.aliases.slice().sort()),"Restored stable network address differs");
      const internal=verifyInternal();
      need(internal.ordinary>0&&internal.opencodeCatalog>0&&internal.jcodeCatalog>0&&internal.opencodeUpstream>0&&internal.jcodeUpstream>0&&internal.aliases,"Restored internal relay routes failed");
    }
    const result={...state,phase:"legacy-rolled-back",external};writeState(result);return result;
  }catch(error){
    if(r.get(ingress.Id).State.Running)r.stop(ingress.Id);
    if(r.get(old.Id).State.Running)r.stop(old.Id);
    if(networkTouched){
      for(const c of [ingress,current])if(r.get(c.Id).NetworkSettings?.Networks?.[edge.network])r.disconnectNetwork(edge.network,c.Id);
      r.connectNetwork(edge.network,ingress.Id,null,edge.aliases);
      r.connectNetwork(edge.network,current.Id,edge.ip,edge.aliases);
    }
    if(!r.get(current.Id).State.Running){r.ensureNone();r.start(current.Id);}
    r.verify(current.Id,key,true);verifyExternal();if(edge)verifyInternal();throw error;
  }
}

/** Real checks only read state/metadata; no inference. */
export function migrationChecks(run,root){
  const docker=(...a)=>run("docker",a);
  const status=()=>docker("ps","--format","{{.Names}}").trim().split(/\r?\n/);
  const select=(names,regex,label)=>{const a=names.filter(x=>regex.test(x));need(a.length===1,"Expected one active "+label);return a[0];};
  const cb=path.resolve(root,"../../ORCHESTRA/company-brain");
  function ingressEvidence(c){
    const text=docker("exec",c.Id,"sh","-ec","nginx -t >/dev/null 2>&1 && cat "+INGRESS_PATH);
    const target=/set\s+\$ccr_green\s+([^;]+);/.exec(text)?.[1];
    return {valid:/listen\s+8080\s+default_server;/.test(text)&&/proxy_pass\s+http:\/\/\$ccr_green;/.test(text),target,sha256:sha(text)};
  }
  function stoppedIngressEvidence(c){
    const code="import subprocess,sys,tarfile,io,hashlib,json; b=subprocess.check_output(['docker','cp',sys.argv[1]+':'+sys.argv[2],'-']); t=tarfile.open(fileobj=io.BytesIO(b)); a=t.getmembers(); assert len(a)==1 and a[0].isfile(); data=t.extractfile(a[0]).read(); print(json.dumps({'sha256':hashlib.sha256(data).hexdigest()}))";
    return JSON.parse(run("python3",["-c",code,c.Id,INGRESS_PATH]));
  }
  function connections(closed=false){
    try{
      const lines=run("ss",["-Htn","state","established"]).split(/\n/).filter(Boolean);
      let legacy=0,stableBusy=0,stableIdle=0;
      for(const line of lines){
        const cols=line.trim().split(/\s+/);
        if(cols.slice(2,4).some(v=>/:(32768|32769|32770)$/.test(v)))legacy++;
        else if(cols.slice(2,4).some(v=>/:3458$/.test(v))){
          if(Number(cols[0])||Number(cols[1]))stableBusy++;else stableIdle++;
        }
      }
      return {legacy,stableBusy,stableIdle,blocking:legacy+stableBusy+(closed?stableIdle:0)};
    }catch{return {legacy:null,stableBusy:null,stableIdle:null,blocking:null};}
  }
  function audit(rows,source,ingressClosed=false){
    try{
      const names=status(), active=rows.filter(c=>names.includes(name(c)));
      let requestPending=0,appSockets=0,admissionPending=0,rawPending=0;
      const code=`const fs=require('fs');const {DatabaseSync}=require('node:sqlite');const p='/data/.claude-code-router/app-data/';const d=new DatabaseSync(p+'request-logs.sqlite',{readOnly:true});const q=d.prepare("SELECT count(*) n FROM request_logs WHERE completed_at IS NULL OR completed_at = ''").get().n;let sockets=0;for(const f of ['/proc/net/tcp','/proc/net/tcp6']){sockets+=fs.readFileSync(f,'utf8').trim().split('\\n').slice(1).map(l=>l.trim().split(/\\s+/)).filter(r=>r[3]==='01'&&parseInt(r[1].split(':')[1],16)===8080&&(process.argv[1]==='stale'||process.argv[1]==='source-closed'||r[4].split(':').some(v=>parseInt(v,16)>0))).length;}let admissions=0,raw=0;if(process.argv[1]?.startsWith('source')){const a=new DatabaseSync(p+'request-logs.sqlite.admissions.sqlite',{readOnly:true});admissions=a.prepare("SELECT count(*) n FROM request_log_admissions WHERE state NOT IN ('committed','rejected')").get().n;raw=a.prepare('SELECT count(*) n FROM request_log_raw_admission_pending').get().n;}console.log(JSON.stringify({q,sockets,admissions,raw}));`;
      for(const c of active){
        // Use exact source admission DB; obsolete instances need only no pending requests/sockets.
        const x=JSON.parse(docker("exec",c.Id,"node","-e",code,"--",c.Id===source.Id?(ingressClosed?"source-closed":"source-open"):name(c)===PREFIX?"ingress":"stale"));
        requestPending+=x.q;appSockets+=x.sockets;admissionPending+=x.admissions;rawPending+=x.raw;
      }
      // Exact active source still present until its own stop.
      need(active.some(x=>x.Id===source.Id),"Serving application no longer active during drain audit");
      const swarm=select(names,/^company-brain-swarm-api-(blue|green)$/,"Swarm API");
      const sw=JSON.parse(docker("exec",swarm,"bun","-e",`import {Database} from 'bun:sqlite';const d=new Database('/app/data/agent-swarm-db.sqlite',{readonly:true});console.log(JSON.stringify({tasks:d.query("SELECT count(*) n FROM agent_tasks WHERE status NOT IN ('completed','failed','cancelled')").get().n,runs:d.query("SELECT count(*) n FROM workflow_runs WHERE status NOT IN ('completed','failed','cancelled','skipped')").get().n}));`));
      const t3=JSON.parse(run("python3",["-c",`import sqlite3,json,sys
d=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
q=lambda s:d.execute(s).fetchone()[0]
print(json.dumps({'runs':q("SELECT count(*) FROM orchestration_v2_projection_runs WHERE status NOT IN ('completed','failed','interrupted')"),'attempts':q("SELECT count(*) FROM orchestration_v2_projection_run_attempts WHERE status NOT IN ('completed','failed','interrupted')"),'sessions':q("SELECT count(*) FROM orchestration_v2_projection_provider_sessions WHERE status!='stopped'"),'requests':q("SELECT count(*) FROM orchestration_v2_projection_runtime_requests WHERE status NOT IN ('cancelled','resolved')"),'turns':q("SELECT count(*) FROM orchestration_v2_projection_provider_turns t LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id=t.run_attempt_id WHERE t.status='running' AND (a.status IS NULL OR a.status NOT IN ('failed','interrupted','completed'))"),'workflows':q("SELECT count(*) FROM workflow_runs WHERE status NOT IN ('completed','failed','cancelled','stopped')")}))`,path.join(cb,".runtime/company-brain-service/home/userdata/statev2.sqlite")]));
      const ids=docker("ps","-q").trim().split(/\r?\n/).filter(Boolean);
      let legacyClients=0;
      if(ids.length)for(const c of JSON.parse(docker("inspect",...ids))){
        if(name(c).startsWith(PREFIX))continue;
        for(const [k,v] of Object.entries(envRecord(c.Config?.Env)))if(/url|port|host|base|router|proxy|gateway/i.test(k)&&/(?:^|\D)(32768|32769|32770)(?:\D|$)/.test(v))legacyClients++;
      }
      return {requestPending,appSockets,admissionPending,rawPending,swarmTasks:sw.tasks,swarmRuns:sw.runs,
        t3Runs:t3.runs,t3Attempts:t3.attempts,t3Sessions:t3.sessions,t3Requests:t3.requests,t3Turns:t3.turns,t3Workflows:t3.workflows,legacyClients};
    }catch(error){return null;}
  }
  function external(key){
    const ts=JSON.parse(run("tailscale",["status","--json"])).Self?.DNSName?.replace(/\.$/,"");
    need(ts&&/^[a-zA-Z0-9.-]+\.ts\.net$/.test(ts),"Tailscale DNS unavailable");
    const names=status(), search=select(names,/^openviking-search-(blue|green)$/,"OpenViking relay"), ov=select(names,/^openviking-app-(blue|green)$/,"OpenViking app");
    const squid=docker("exec",search,"cat","/etc/squid/squid.conf");
    const relay=/^http_port\s+(10\.\d+\.\d+\.\d+:3459)\s+accel\b/m.exec(squid)?.[1];
    need(relay&&/^cache_peer\s+127\.0\.0\.1\s+parent\s+3458\s/m.test(squid),"OpenViking relay route differs");
    const code='const u=process.env.CCR_VERIFY_ORIGIN; (async()=>{const r=await fetch(u+"/v1/models",{headers:{Authorization:"Bearer "+process.env.CCR_VERIFY_KEY,Connection:"close"},signal:AbortSignal.timeout(5000)});if(!r.ok)process.exit(1);const j=await r.json();if(!Array.isArray(j.data)||!j.data.length)process.exit(2);console.log(j.data.length)})().catch(()=>process.exit(3))';
    const probe=origin=>Number(run(process.execPath,["-e",code],{CCR_VERIFY_ORIGIN:origin,CCR_VERIFY_KEY:key}).trim());
    const py="import os,urllib.request,json; req=urllib.request.Request(os.environ['CCR_VERIFY_ORIGIN']+'/v1/models',headers={'Authorization':'Bearer '+os.environ['CCR_VERIFY_KEY'],'Connection':'close'}); r=urllib.request.urlopen(req,timeout=5); print(len(json.load(r)['data']))";
    return {local:probe("http://127.0.0.1:3458"),tailscale:probe("http://"+ts+":3458"),relay:Number(run("docker",["exec","--env","CCR_VERIFY_ORIGIN","--env","CCR_VERIFY_KEY",ov,"python","-c",py],{CCR_VERIFY_ORIGIN:"http://"+relay,CCR_VERIFY_KEY:key}).trim())};
  }
  return {ingressEvidence,stoppedIngressEvidence,audit,external,connections};
}
