/** Owner-host, one-copy CCR release control, including an explicit exact legacy migration. */
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync, openSync, closeSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {migrationPlan,executeMigration,migrationChecks,legacyRollbackPlan,executeLegacyRollback} from "./migrate-legacy-release.mjs";
import {networkRepairPlan,executeNetworkRepair,repairChecks} from "./repair-release-network.mjs";
import {historyReleasePlan,executeHistoryRelease,retentionReleasePlan,executeRetentionRelease,retentionRollbackPlan,executeRetentionRollback} from "./release-persistent-logs.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PREFIX = "claude-code-router";
const CCR_NAME = /^claude-code-router(?:$|-)/;
const CANONICAL = /^claude-code-router-(blue|green)$/;
const STATES = path.join(ROOT, ".tmp", "ccr-release-state.json");
const LOCK = path.join(ROOT, ".tmp", "ccr-release.lock");
const HASH = /^[a-f0-9]{40}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const EXPECTED_OVERRIDES = [
  "CCR_DOCKER_SYNC_PUBLIC_ENDPOINT","CCR_GATEWAY_CORE_PORT","CCR_NO_GATEWAY","CCR_PUBLIC_BASE_URL",
  "CCR_WEB_ALLOWED_ORIGINS","CCR_WEB_AUTH_TOKEN","CCR_WEB_AUTH_TOKEN_QUERY"
].sort();
const ENV_PATH = path.join(ROOT,".env");
const fail = msg => { throw new Error(msg); };
const need = (condition, msg) => { if (!condition) fail(msg); };
const json = text => JSON.parse(text);
const sha = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const same = (a,b) => typeof a === "string" && typeof b === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const envRecord = values => Object.fromEntries((values ?? []).map(x => { const i=x.indexOf("="); return [x.slice(0,i),x.slice(i+1)]; }));
const nameOf = c => c.Name.replace(/^\//, "");
const slotOf = c => CANONICAL.exec(nameOf(c))?.[1];
const volumeOf = c => c.Mounts?.length === 1 && c.Mounts[0].Type === "volume" && c.Mounts[0].Destination === "/data" && c.Mounts[0].RW ? c.Mounts[0].Name : null;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);

export function command(binary, args, extraEnv={}) {
  try {
    return execFileSync(binary,args,{encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:120_000,maxBuffer:32*1024*1024,env:{...process.env,...extraEnv}});
  } catch (error) {
    // Never print stderr, inspect data, command arguments or environment.
    fail(binary+" "+(args[0]??"")+" failed (exit "+(error.status??"unknown")+")");
  }
}

export function readPrivateEnv(file) {
  if (!file || !existsSync(file)) return {};
  const st=statSync(file);
  need(st.isFile() && (st.mode&0o077)===0,"Existing ENV_FILE must be a private regular file (0600)");
  const out={};
  for (const raw of readFileSync(file,"utf8").split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const match=/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
    need(match,"ENV_FILE must contain literal KEY=value entries, not shell code");
    const [,key,rawValue]=match;
    need(!Object.hasOwn(out,key),"Duplicate ENV_FILE variable: "+key);
    // Exact literal env source only: no interpolation, expansion, newlines.
    const quoted=/^(['"])(.*)\1$/.exec(rawValue);
    out[key]=quoted?quoted[2]:rawValue;
  }
  return out;
}

export function requiredOverrides(container, image) {
  const active=envRecord(container.Config?.Env), defaults=envRecord(image.Config?.Env);
  return Object.fromEntries(Object.entries(active).filter(([k,v])=>defaults[k]!==v));
}

export function topology(rows) {
  const active=rows.filter(c=>c.State?.Running);
  const legacy=active.filter(c=>!CANONICAL.test(nameOf(c))).map(nameOf);
  const blockers=[];
  if (legacy.length) blockers.push("Legacy active CCR containers: "+legacy.join(", "));
  if (active.length!==1) blockers.push("Expected exactly one active CCR application, found "+active.length);
  const current=active.length===1 && CANONICAL.test(nameOf(active[0]))?active[0]:null;
  if (current && !volumeOf(current)) blockers.push("Current CCR must mount exactly one writable named /data volume");
  if (current && current.State.Health?.Status!=="healthy") blockers.push("Current CCR is not healthy");
  return {active,legacy,current,blockers};
}

/** Rollout may only restart a known canonical slot, never the old ingress.
 * Current legacy topology is deliberately rejected until separately migrated. */
export function releasePlan({rows,images,receipt,slot,centralEnv={},envSource="live",connections,verifyKeyAvailable,rollbackState=null,action="apply"}) {
  const t=topology(rows), blockers=[...t.blockers];
  const current=t.current;
  if(rollbackState?.network_repair || Object.values(current?.NetworkSettings?.Networks??{}).some(e=>e.IPAMConfig?.IPv4Address)) blockers.push("Static network edge requires separately verified slot transfer; generic canonical apply/rollback blocked");
  const source=current??t.active.find(c=>images[c.Image]?.Config?.Labels?.["org.opencontainers.image.revision"]===receipt?.base);
  const image=source?images[source.Image]:null;
  const overrides=image?requiredOverrides(source,image):{};
  const actualNames=Object.keys(overrides).sort();
  const unexpected=actualNames.filter(k=>!EXPECTED_OVERRIDES.includes(k));
  const absent=EXPECTED_OVERRIDES.filter(k=>!actualNames.includes(k));
  if(unexpected.length||absent.length)blockers.push("Live override composition differs; unexpected: "+unexpected.join(", ")+"; missing: "+absent.join(", "));
  if(!["live","file"].includes(envSource))blockers.push("ENV_SOURCE must be live or file");
  const missing=envSource==="file"?Object.entries(overrides).filter(([k,v])=>!same(centralEnv[k],v)).map(([k])=>k).sort():[];
  if (missing.length) blockers.push("Missing or unequal existing ENV_FILE variables: "+missing.join(", "));
  if (!verifyKeyAvailable) blockers.push("VERIFY_KEY_FILE missing or not private; existing CCR API key required for GET /v1/models");
  if (connections===null) blockers.push("Cannot establish connection drain");
  else if (connections>0) blockers.push("Established CCR connections: "+connections);
  if (!["blue","green"].includes(slot)) blockers.push("SLOT must be blue or green");
  if (current && slot===slotOf(current)) blockers.push("Target SLOT must differ from active slot");
  const targetName=PREFIX+"-"+slot;
  const existing=rows.find(c=>nameOf(c)===targetName);
  const candidate=receipt?.image?images[receipt.image]:null;
  const labels=candidate?.Config?.Labels??{};
  if (action==="apply") {
    if (!receipt || !HASH.test(receipt.candidate??"") || !HASH.test(receipt.base??"") || !HASH.test(receipt.patch??"") ||
      !IMAGE.test(receipt.image??"") || !receipt.verification?.source_exact_diff || !receipt.verification?.built_bundle_contains_fix || receipt.verification?.artifact_wire_regression!=="10/10") blockers.push("Prepared source/image verification receipt missing");
    if (!candidate || candidate.Id!==receipt?.image || labels["org.opencontainers.image.revision"]!==receipt?.candidate ||
      labels["ccr.release.base"]!==receipt?.base || labels["ccr.release.patch"]!==receipt?.patch || labels["ccr.gateway.revision"]!==receipt?.gateway) blockers.push("Immutable candidate image/labels do not match prepared receipt");
    if (current && image?.Config?.Labels?.["org.opencontainers.image.revision"]!==receipt?.base) blockers.push("Candidate must be based on exact active source revision");
    if (existing) blockers.push("Target slot already exists; preserve/reconcile its rollback state before reuse");
  } else {
    if (!rollbackState || rollbackState.phase!=="live" || rollbackState.new_id!==current?.Id ||
      rollbackState.old_id!==existing?.Id || existing?.State?.Running || volumeOf(existing??{})!==volumeOf(current??{})) blockers.push("Rollback receipt does not identify this exact stopped slot and shared volume");
  }
  let bindings=[];
  if (current) {
    const host=current.HostConfig??{};
    bindings=host.PortBindings?.["8080/tcp"]??[];
    if (Object.keys(host.PortBindings??{}).length!==1 || !bindings.length || bindings.some(b=>b.HostPort!=="3458")) blockers.push("Active slot must publish stable 3458 -> 8080 only");
    if (host.Privileged || host.ReadonlyRootfs || !host.NetworkMode || !["unless-stopped","always","no"].includes(host.RestartPolicy?.Name)) blockers.push("Unsupported active container runtime policy");
    if (host.Binds?.length && host.Binds.some(b=>!b.includes(":/data"))) blockers.push("Unexpected bind mount");
  }
  const plan={action,slot,active:t.active.map(c=>({name:nameOf(c),id:c.Id,image:c.Image})),
    source:source?{name:nameOf(source),id:source.Id,image:source.Image,volume:volumeOf(source)}:null,
    target:targetName,candidate:receipt?.image??null, bindings, connections, env_source:envSource, override_names:actualNames, missing_env:missing,
    blockers,ready:blockers.length===0};
  return {...plan,confirm:sha(plan)};
}

export function runner(run=command) {
  const docker=(...args)=>run("docker",args);
  const all=()=> {
    const names=docker("ps","-a","--format","{{.Names}}").trim().split(/\r?\n/).filter(n=>CCR_NAME.test(n));
    return names.length?json(docker("inspect",...names)):[];
  };
  const lookupImage=id=>{try { return json(docker("image","inspect",id))[0]; } catch { return null; }};
  const active=()=>all().filter(c=>c.State?.Running);
  const ensureNone=()=>need(active().length===0,"Refusing to start a second CCR");
  const ensureVolumeIdle=volume=>need(!docker("ps","--filter","volume="+volume,"--format","{{.Names}}").trim(),"Another running container mounts CCR data");
  const stop=id=>docker("stop","--time","30",id);
  const remove=id=>docker("rm",id);
  const rename=(id,name)=>docker("rename",id,name);
  const start=id=>{ensureNone();docker("start",id);};
  const startLegacy=(id,allowed)=>{need(allowed.includes(id)&&active().every(c=>allowed.includes(c.Id)),"Unexpected application active during exact legacy restoration");docker("start",id);};
  const get=id=>json(docker("inspect",id))[0];
  const disconnectNetwork=(network,id)=>docker("network","disconnect",network,id);
  const connectNetwork=(network,id,ip,aliases=[])=>docker("network","connect",...(ip?["--ip",ip]:[]),...aliases.flatMap(a=>["--alias",a]),network,id);
  const verify=(id,key,publicPort=false)=> {
    const code='const u=process.env.CCR_VERIFY_ORIGIN; (async()=>{const h=await fetch(u+"/health",{signal:AbortSignal.timeout(3000)}); if(!h.ok) process.exit(2); const r=await fetch(u+"/v1/models",{headers:{Authorization:"Bearer "+process.env.CCR_VERIFY_KEY},signal:AbortSignal.timeout(5000)}); if(!r.ok) process.exit(3); const j=await r.json(); if(!Array.isArray(j.data)||!j.data.length)process.exit(4); console.log("health and catalog ok ("+j.data.length+")")})().catch(()=>process.exit(5))';
    for(let i=0;i<30;i++) {
      try {
        const output=publicPort?run(process.execPath,["-e",code],{CCR_VERIFY_ORIGIN:"http://127.0.0.1:3458",CCR_VERIFY_KEY:key}):
          run("docker",["exec","--env","CCR_VERIFY_ORIGIN","--env","CCR_VERIFY_KEY",id,"node","-e",code],
            {CCR_VERIFY_ORIGIN:"http://127.0.0.1:8080",CCR_VERIFY_KEY:key});
        return output.trim();
      } catch { if(i<29)sleep(1000); }
    }
    fail("Health/catalog verification failed (no model generation called)");
  };
  const launch=({source,slot,image,overrides,publicPort,operationId,runtimeLogs=false})=>{
    ensureNone();ensureVolumeIdle(volumeOf(source));
    const args=["run","-d","--name",PREFIX+"-"+slot,"--network",source.HostConfig.NetworkMode,
      "--restart",publicPort?source.HostConfig.RestartPolicy.Name:"no",
      "--mount","type=volume,source="+volumeOf(source)+",target=/data"];
    const edge=source.NetworkSettings?.Networks?.[source.HostConfig.NetworkMode];
    if(edge?.IPAMConfig?.IPv4Address)args.push("--ip",edge.IPAMConfig.IPv4Address);
    for(const alias of edge?.Aliases??[])args.push("--network-alias",alias);
    if(runtimeLogs)args.push("--log-driver","json-file","--log-opt","max-size=16m","--log-opt","max-file=4");
    if(operationId)args.push("--label","ccr.release.operation="+operationId);
    for(const k of Object.keys(overrides))args.push("--env",k);
    if(publicPort)for(const b of source.HostConfig.PortBindings["8080/tcp"]) {
      const host=b.HostIp? (b.HostIp.includes(":")?"["+b.HostIp+"]":b.HostIp)+":":"";
      args.push("--publish",host+b.HostPort+":8080");
    }
    args.push(image);
    // Pass only names on command line. Existing values remain in memory; no files or keys copied.
    return run("docker",args,overrides).trim();
  };
  const connections=()=>{try{return run("ss",["-Htn","state","established"]).split(/\n/).filter(line=>/:(?:3458|32768|32769|32770)(?:\s|$)/.test(line)).length;}catch{return null;}};
  return {all,lookupImage,active,ensureNone,ensureVolumeIdle,stop,remove,rename,start,startLegacy,get,disconnectNetwork,connectNetwork,verify,launch,connections};
}

export function executeApply(r,{plan,source,slot,image,overrides,key,writeState}) {
  need(plan.ready,"Release plan blocked");
  let nextId=null,oldStopped=false;
  need(r.connections()===0,"New active connections appeared; maintenance/drain required");
  try {
    r.stop(source.Id);oldStopped=true;r.ensureNone();
    nextId=r.launch({source,slot,image,overrides,publicPort:false,operationId:plan.confirm});
    r.verify(nextId,key,false);
    r.stop(nextId);r.remove(nextId);nextId=null;r.ensureNone();
    nextId=r.launch({source,slot,image,overrides,publicPort:true,operationId:plan.confirm});
    r.verify(nextId,key,true);
    need(r.active().length===1 && r.active()[0].Id===nextId,"Exactly one new CCR must serve");
    const state={phase:"live",old_id:source.Id,new_id:nextId,old_image:source.Image,new_image:image,volume:volumeOf(source),slot};
    writeState(state);return state;
  } catch(error) {
    // Never remove an unknown container. If docker run failed after creation,
    // a known slot/image can be reconciled, otherwise leave it blocked.
    const candidate=r.all().find(c=>(nextId?c.Id===nextId:
      Boolean(plan.confirm)&&nameOf(c)===PREFIX+"-"+slot&&c.Config?.Labels?.["ccr.release.operation"]===plan.confirm) && c.Image===image);
    if (candidate) {if(candidate.State.Running)r.stop(candidate.Id);r.remove(candidate.Id);}
    if(oldStopped||!r.get(source.Id).State.Running){r.ensureNone();r.start(source.Id);r.verify(source.Id,key,true);}
    throw error;
  }
}

export function executeRollback(r,{plan,current,old,key,writeState,state}) {
  need(plan.ready,"Rollback plan blocked");
  need(r.connections()===0,"New active connections appeared; maintenance/drain required");
  r.stop(current.Id);
  try {
    r.ensureNone();r.start(old.Id);r.verify(old.Id,key,true);
    need(r.active().length===1 && r.active()[0].Id===old.Id,"Exactly one old CCR must serve");
    const result={...state,phase:"rolled-back"};writeState(result);return result;
  } catch(error) {
    if(r.get(old.Id).State.Running)r.stop(old.Id);
    r.ensureNone();r.start(current.Id);r.verify(current.Id,key,true);throw error;
  }
}

function privateKey(file) {
  if(!file)return null;
  try {const st=statSync(file);if(!st.isFile()||(st.mode&0o077)!==0)return null;return readFileSync(file,"utf8").trim()||null;}catch{return null;}
}

function args(argv) {
  const out={mode:"plan",slot:"blue","env-source":"live",receipt:path.join(ROOT,".tmp","release-ccr","ccr-release-source.json")};
  for(let i=0;i<argv.length;i+=2){need(argv[i]?.startsWith("--")&&argv[i+1]!==undefined,"Invalid named argument");out[argv[i].slice(2)]=argv[i+1];}
  return out;
}
function writeState(value) {
  const pending=STATES+".new";
  writeFileSync(pending,JSON.stringify(value,null,2)+"\n",{mode:0o600,flag:"wx"});
  renameSync(pending,STATES);
}
function main() {
  const a=args(process.argv.slice(2)), r=runner();
  need(["plan","apply","rollback-plan","rollback","plan-env","prepare-env","plan-migrate","migrate","plan-legacy-rollback","legacy-rollback","plan-network-repair","repair-network","plan-history","history","plan-retention","retention","plan-retention-rollback","retention-rollback"].includes(a.mode),"Unknown MODE");
  const action=a.mode.startsWith("rollback")?"rollback":"apply";
  const receiptPath=path.resolve(a.receipt);
  need(receiptPath.startsWith(ROOT+path.sep),"Prepared receipt must be inside CCR project");
  const receipt=existsSync(receiptPath)?json(readFileSync(receiptPath,"utf8")):null;
  const rows=r.all(), images={};
  for(const id of new Set([...rows.map(c=>c.Image),receipt?.image].filter(Boolean)))images[id]=r.lookupImage(id);
  const state=existsSync(STATES)?json(readFileSync(STATES,"utf8")):null;
  // Choose only an exact, pinned serving source for optional single-file initialization.
  if(["plan-env","prepare-env"].includes(a.mode)){
    const active=rows.filter(c=>c.State?.Running&&images[c.Image]?.Config?.Labels?.["org.opencontainers.image.revision"]===receipt?.base);
    need(active.length===1,"Expected exactly one pinned serving source for ENV initialization");
    const source=active[0], overrides=requiredOverrides(source,images[source.Image]);
    need(JSON.stringify(Object.keys(overrides).sort())===JSON.stringify(EXPECTED_OVERRIDES),"Live environment composition differs");
    need(Object.values(overrides).every(v=>typeof v==="string"&&!/[\r\n\0]/.test(v)&&!/^(['"]).*\1$/.test(v)),"Live values cannot be serialized as exact literal env entries");
    need(!existsSync(ENV_PATH),"Root CCR .env already exists; never overwrite it");
    command("git",["-C",ROOT,"check-ignore","--quiet",".env"]);
    const plan={action:"prepare-env",source_id:source.Id,source_image:source.Image,keys:EXPECTED_OVERRIDES,file:".env",mode:"0600"};
    const confirm=sha(plan);
    console.log(JSON.stringify({...plan,confirm},null,2));
    if(a.mode==="plan-env")return;
    need(a.confirm===confirm&&a.maintenance==="confirmed","Exact plan-env CONFIRM and owner-approved MAINTENANCE=confirmed required");
    const latest=r.get(source.Id);
    const fresh=requiredOverrides(latest,images[source.Image]);
    need(latest.State.Running&&EXPECTED_OVERRIDES.every(k=>same(fresh[k],overrides[k])),"Serving environment drifted; refusing initialization");
    // O_EXCL; the only canonical dotenv file, ignored by Git, no copies/values logged.
    const fp=openSync(ENV_PATH,"wx",0o600);
    try {writeFileSync(fp,EXPECTED_OVERRIDES.map(k=>k+"="+overrides[k]).join("\n")+"\n");}
    finally {closeSync(fp);}
    const stored=readPrivateEnv(ENV_PATH);
    need(EXPECTED_OVERRIDES.every(k=>same(stored[k],overrides[k])),"Canonical file readback mismatch");
    console.log("Canonical .env initialized and verified (values not printed)");
    return;
  }
  const centralEnv=a["env-source"]==="file"?readPrivateEnv(a["release-env"]||ENV_PATH):{}, key=privateKey(a["verify-key-file"]||null);
  if(["plan-retention","retention","plan-retention-rollback","retention-rollback"].includes(a.mode)){
    const checks=migrationChecks(command,ROOT), rc=repairChecks(command,ROOT);
    const cb=path.resolve(ROOT,"../../ORCHESTRA/company-brain/.secrets");
    const keys={ordinary:key,opencode:privateKey(path.join(cb,"OpenCode/ccr.key")),jcode:privateKey(path.join(cb,"J-Code/ccr.key"))};
    const compactScript=path.join(ROOT,"scripts/compact-request-history.py"), backupRoot=path.join(ROOT,".tmp/release-ccr");
    const compactCommand=(mode,target,options=[])=>json(command("sudo",["-n","python3",compactScript,mode,"--target-volume",target,...options]));
    const policy=["--days","3","--timezone","UTC"],rollback=a.mode.endsWith("-rollback");
    const inspectPlan=()=>{
      const rows=r.all(), current=rows.find(c=>c.State.Running), target=rows.find(c=>nameOf(c)===PREFIX+"-"+a.slot), volume=volumeOf(current??{});
      const baseImage=current?r.lookupImage(current.Image):null,candidate=receipt?.image?r.lookupImage(receipt.image):null,targetImage=target?r.lookupImage(target.Image):null;
      const overrides=current&&baseImage?requiredOverrides(current,baseImage):{};
      let activity=null,relays=null,net=null,external=null,internal=null,compact=null;
      try{if(current)activity=checks.audit(rows,current);}catch{}
      try{relays=rc.discover();}catch{}
      try{if(current)net=rc.network(current.HostConfig.NetworkMode);}catch{}
      try{if(key)external=checks.external(key);}catch{}
      try{if(relays&&Object.values(keys).every(Boolean))internal=rc.verifyInternal(relays,keys);}catch{}
      try{if(volume){const c=compactCommand("plan",volume,policy);compact={...c,ready:true};}}catch{}
      const common={rows,state,slot:a.slot,net,relays,activity,connections:checks.connections().blocking,external,internal,compact,keysAvailable:Object.values(keys).every(Boolean)};
      const plan=rollback?retentionRollbackPlan({...common,oldImage:targetImage}):retentionReleasePlan({...common,receipt,candidate,baseImage,targetImage,overrideNames:Object.keys(overrides)});
      return {plan,rows,current,target,overrides,volume};
    };
    const f=inspectPlan();console.log(JSON.stringify(f.plan,null,2));
    if(a.mode.startsWith("plan-"))return;
    need(f.plan.ready&&a.confirm===f.plan.confirm&&a.maintenance==="confirmed","Exact owner-approved retention release or rollback plan required");
    const lock=openSync(LOCK,"wx",0o600);
    try{
      const latest=inspectPlan();need(latest.plan.ready&&latest.plan.confirm===f.plan.confirm,"Retention release state changed");
      const {plan}=latest;
      const common={plan,current:latest.current,state,key,writeState,audit:()=>checks.audit(latest.rows,latest.current),
       socketCheck:closed=>checks.connections(closed).blocking,verifyExternal:()=>checks.external(key),verifyInternal:()=>rc.verifyInternal(rc.discover(),keys),networkProof:id=>rc.proof(id,plan.network)};
      if(rollback){
        const result=executeRetentionRollback(r,{...common,old:latest.target,
          verifyLogical:()=>{const v=compactCommand("plan",latest.volume,policy);need(v.confirm===plan.compact.confirm,"Rollback logical history differs from approved baseline");}});
        console.log(JSON.stringify(result,null,2));return;
      }
      const backup=path.join(backupRoot,"retention-backup-"+plan.confirm),opts=["--backup-dir",backup];
      const checkBackup=()=>{try{command("sudo",["-n","test","-f",path.join(backup,"manifest.json")]);return true;}catch{return false;}};
      const verifyCompact=()=>{const v=compactCommand("verify",latest.volume,opts);need(v.verified===true,"Compacted history verification failed");return v;};
      const result=executeRetentionRelease(r,{...common,target:latest.target,overrides:latest.overrides,
        compactApply:()=>{const m=compactCommand("apply",latest.volume,[...policy,...opts,"--confirm",plan.compact.confirm]);need(m.verified===true,"Offline compaction backup/apply failed");return {...m,...verifyCompact()};},
        compactRestore:()=>{if(checkBackup()){const x=compactCommand("restore",latest.volume,[...opts,"--confirm",plan.compact.confirm]);need(x.restored===true,"Pre-compaction restore failed; prior binary stays stopped");}},
        compactVerify:verifyCompact,
        verifyFiles:id=>{
          const code='const fs=require("fs");const p="/data/logs";const s=fs.statSync(p+"/docker-stream.log");const n=fs.statSync(p+"/nginx/access.log");if(!s.isFile()||!s.size||!n.isFile()||!n.size||fs.readlinkSync("/var/log/nginx")!==p+"/nginx"||process.env.CCR_REQUEST_LOG_RETENTION_DAYS!=="3"||Intl.DateTimeFormat().resolvedOptions().timeZone!=="UTC"||!fs.statSync("/data/.pm2/logs").isDirectory())process.exit(1);';
          command("docker",["exec",id,"node","-e",code]);const cfg=r.get(id).HostConfig.LogConfig;need(cfg.Type==="json-file"&&cfg.Config["max-size"]==="16m"&&cfg.Config["max-file"]==="4","Docker log rotation policy differs");
        }});
      console.log(JSON.stringify(result,null,2));return;
    }finally{closeSync(lock);unlinkSync(LOCK);}
  }
  if(["plan-history","history"].includes(a.mode)){
    const checks=migrationChecks(command,ROOT), rc=repairChecks(command,ROOT);
    const cb=path.resolve(ROOT,"../../ORCHESTRA/company-brain/.secrets");
    const keys={ordinary:key,opencode:privateKey(path.join(cb,"OpenCode/ccr.key")),jcode:privateKey(path.join(cb,"J-Code/ccr.key"))};
    const history=path.join(ROOT,"scripts/merge-request-history.py"), backupRoot=path.join(ROOT,".tmp/release-ccr");
    const historyCommand=(mode,target,sources=[],options=[])=>json(command("sudo",["-n","python3",history,mode,"--target-volume",target,...sources.flatMap(v=>["--source-volume",v]),...options]));
    const inspectPlan=()=>{
      const rows=r.all(), current=rows.find(c=>c.State.Running), target=volumeOf(current??{});
      const sources=[...new Set(rows.map(volumeOf).filter(v=>v&&v!==target))].sort();
      const baselineImage=current?r.lookupImage(current.Image):null, candidate=receipt?.image?r.lookupImage(receipt.image):null;
      const overrides=current&&baselineImage?requiredOverrides(current,baselineImage):{};
      let activity=null,relays=null,net=null,external=null,internal=null,merge=null;
      try{if(current)activity=checks.audit(rows,current);}catch{}
      try{relays=rc.discover();}catch{}
      try{if(current)net=rc.network(current.HostConfig.NetworkMode);}catch{}
      try{if(key)external=checks.external(key);}catch{}
      try{if(relays&&Object.values(keys).every(Boolean))internal=rc.verifyInternal(relays,keys);}catch{}
      try{if(target&&sources.length)merge={...historyCommand("plan",target,sources),ready:true};}catch{}
      const plan=historyReleasePlan({rows,state,slot:a.slot,receipt,candidate,net,relays,activity,connections:checks.connections().blocking,external,internal,merge,overrideNames:Object.keys(overrides),keysAvailable:Object.values(keys).every(Boolean)});
      return {plan,rows,current,overrides,relays};
    };
    const f=inspectPlan();console.log(JSON.stringify(f.plan,null,2));
    if(a.mode==="plan-history")return;
    need(f.plan.ready&&a.confirm===f.plan.confirm&&a.maintenance==="confirmed","Exact owner-approved history release plan required");
    const lock=openSync(LOCK,"wx",0o600);
    try{
      const latest=inspectPlan();need(latest.plan.ready&&latest.plan.confirm===f.plan.confirm,"History release state changed");
      const {plan}=latest,backup=path.join(backupRoot,"history-backup-"+plan.confirm);
      const opts=["--backup-dir",backup];
      const checkBackup=()=>{try{command("sudo",["-n","test","-f",path.join(backup,"manifest.json")]);return true;}catch{return false;}};
      const verifyMerge=()=>{const v=historyCommand("verify",plan.target_volume,[],opts);need(v.verified===true,"History content verification failed");return v;};
      const result=executeHistoryRelease(r,{plan,current:latest.current,state,key,overrides:latest.overrides,writeState,
        audit:()=>checks.audit(latest.rows,latest.current),socketCheck:closed=>checks.connections(closed).blocking,
        archive:()=>json(command("sudo",["-n","python3",path.join(ROOT,"scripts/archive-service-history.py"),"--target-volume",plan.target_volume,"--expected-ids",...plan.sources.map(c=>c.id)])),
        mergeApply:()=>{const m=historyCommand("apply",plan.target_volume,plan.source_volumes,[...opts,"--confirm",plan.merge.confirm]);need(m.applied===true,"Offline history apply failed");return {...m,...verifyMerge()};},
        mergeRestore:()=>{if(checkBackup()){const x=historyCommand("restore",plan.target_volume,[],[...opts,"--confirm",plan.merge.confirm]);need(x.restored===true,"Pre-merge restore failed; old pruning binary stays stopped");}},
        mergeVerify:verifyMerge,
        verifyFiles:id=>{
          const code='const fs=require("fs");const p="/data/logs";const s=fs.statSync(p+"/docker-stream.log");const n=fs.statSync(p+"/nginx/access.log");if(!s.isFile()||!s.size||!n.isFile()||!n.size||fs.readlinkSync("/var/log/nginx")!==p+"/nginx"||process.env.CCR_REQUEST_LOG_RETENTION_DAYS!=="0"||!fs.statSync("/data/.pm2/logs").isDirectory())process.exit(1);';
          command("docker",["exec",id,"node","-e",code]);const cfg=r.get(id).HostConfig.LogConfig;need(cfg.Type==="json-file"&&cfg.Config["max-size"]==="16m"&&cfg.Config["max-file"]==="4","Docker log rotation policy differs");
        },
        verifyExternal:()=>checks.external(key),verifyInternal:()=>rc.verifyInternal(rc.discover(),keys),networkProof:id=>rc.proof(id,plan.network)});
      console.log(JSON.stringify(result,null,2));return;
    }finally{closeSync(lock);unlinkSync(LOCK);}
  }
  if(["plan-network-repair","repair-network"].includes(a.mode)){
    const checks=migrationChecks(command,ROOT), rc=repairChecks(command,ROOT);
    const cb=path.resolve(ROOT,"../../ORCHESTRA/company-brain/.secrets");
    const keys={ordinary:key,opencode:privateKey(path.join(cb,"OpenCode/ccr.key")),jcode:privateKey(path.join(cb,"J-Code/ccr.key"))};
    const inspectPlan=()=>{
      const rows=r.all(), current=rows.find(c=>c.Id===state?.new_id);
      let activity=null,relays=null,net=null,external=null;
      try{if(current?.State.Running)activity=checks.audit(rows,current);}catch{}
      try{relays=rc.discover();}catch{}
      try{if(current)net=rc.network(current.HostConfig.NetworkMode);}catch{}
      try{if(key)external=checks.external(key);}catch{}
      const plan=networkRepairPlan({rows,state,net,relays,activity,connections:checks.connections().blocking,external,keysAvailable:Object.values(keys).every(Boolean)});
      return {plan,rows,current,relays};
    };
    const f=inspectPlan();console.log(JSON.stringify(f.plan,null,2));
    if(a.mode==="plan-network-repair")return;
    need(f.plan.ready&&a.confirm===f.plan.confirm&&a.maintenance==="confirmed","Exact owner-approved network repair plan required");
    const lock=openSync(LOCK,"wx",0o600);
    try{
      const latest=inspectPlan();need(latest.plan.ready&&latest.plan.confirm===f.plan.confirm,"Network repair state changed");
      const result=executeNetworkRepair(r,{plan:latest.plan,current:latest.current,state,key,writeState,
        audit:()=>checks.audit(latest.rows,latest.current),socketCheck:closed=>checks.connections(closed).blocking,
        verifyExternal:()=>checks.external(key),networkProof:()=>rc.proof(latest.current.Id,latest.plan.network),
        verifyInternal:()=>rc.verifyInternal(rc.discover(),keys)});
      console.log(JSON.stringify(result,null,2));return;
    }finally{closeSync(lock);unlinkSync(LOCK);}
  }
  if(["plan-legacy-rollback","legacy-rollback"].includes(a.mode)){
    const checks=migrationChecks(command,ROOT);
    const inspectPlan=()=>{
      const rows=r.all(),current=rows.find(c=>c.Id===state?.new_id),old=rows.find(c=>c.Id===state?.old_id),ingress=rows.find(c=>c.Id===state?.ingress_id);
      let activity=null,ingressEvidence=null,externalEvidence=null;
      try{if(current?.State.Running)activity=checks.audit(rows,current);}catch{}
      try{if(ingress&&!ingress.State.Running)ingressEvidence=checks.stoppedIngressEvidence(ingress);}catch{}
      try{if(key)externalEvidence=checks.external(key);}catch{}
      return {plan:legacyRollbackPlan({rows,state,activity,connections:checks.connections().blocking,externalEvidence,ingressEvidence,verifyKeyAvailable:Boolean(key),slot:a.slot}),rows,current,old,ingress};
    };
    const f=inspectPlan();console.log(JSON.stringify(f.plan,null,2));
    if(a.mode==="plan-legacy-rollback")return;
    need(f.plan.ready&&a.confirm===f.plan.confirm&&a.maintenance==="confirmed","Exact owner-approved rollback plan required");
    const lock=openSync(LOCK,"wx",0o600);
    try{
      const latest=inspectPlan();need(latest.plan.ready&&latest.plan.confirm===f.plan.confirm,"Rollback state changed");
      const rc=repairChecks(command,ROOT), cb=path.resolve(ROOT,"../../ORCHESTRA/company-brain/.secrets");
      const keys={ordinary:key,opencode:privateKey(path.join(cb,"OpenCode/ccr.key")),jcode:privateKey(path.join(cb,"J-Code/ccr.key"))};
      if(state.network_repair)need(Object.values(keys).every(Boolean),"Existing internal relay verification keys required for repaired edge rollback");
      const result=executeLegacyRollback(r,{plan:latest.plan,current:latest.current,old:latest.old,ingress:latest.ingress,state,key,
        audit:()=>checks.audit(latest.rows,latest.current),socketCheck:closed=>checks.connections(closed).blocking,
        verifyExternal:()=>checks.external(key),writeState,verifyInternal:()=>rc.verifyInternal(rc.discover(),keys),
        networkProof:id=>rc.proof(id,state.network_repair.network)});
      console.log(JSON.stringify(result,null,2));return;
    }finally{closeSync(lock);unlinkSync(LOCK);}
  }
  if(["plan-migrate","migrate"].includes(a.mode)){
    const checks=migrationChecks(command,ROOT);
    const inspectPlan=()=>{
      const rows=r.all(),images={};
      for(const id of new Set([...rows.map(c=>c.Image),receipt?.image].filter(Boolean)))images[id]=r.lookupImage(id);
      const old=rows.find(c=>nameOf(c)==="claude-code-router-green-463bbf94"&&c.State.Running);
      const ingress=rows.find(c=>nameOf(c)==="claude-code-router"&&c.State.Running);
      const stale=rows.filter(c=>["claude-code-router-green-bd60603d","claude-code-router-green-20261218-105637"].includes(nameOf(c))&&c.State.Running);
      let ingressEvidence=null,activity=null,externalEvidence=null;
      try{if(ingress)ingressEvidence=checks.ingressEvidence(ingress);}catch{}
      try{if(old)activity=checks.audit(rows,old);}catch{}
      try{if(key)externalEvidence=checks.external(key);}catch{}
      const plan=migrationPlan({rows,images,receipt,slot:a.slot,activity,connections:checks.connections().blocking,ingressEvidence,externalEvidence,verifyKeyAvailable:Boolean(key),envSource:a["env-source"],centralEnv});
      return {plan,old,ingress,stale,rows,images};
    };
    const first=inspectPlan();
    console.log(JSON.stringify(first.plan,null,2));
    if(a.mode==="plan-migrate")return;
    need(first.plan.ready,"Migration blocked; no container changed");
    need(a.confirm===first.plan.confirm&&a.maintenance==="confirmed","Exact plan-migrate CONFIRM and approved maintenance required");
    const lock=openSync(LOCK,"wx",0o600);
    try{
      const latest=inspectPlan();
      need(latest.plan.ready&&latest.plan.confirm===first.plan.confirm,"Live topology/activity changed; no container changed");
      const before=requiredOverrides(first.old,first.images[first.old.Image]), now=requiredOverrides(latest.old,latest.images[latest.old.Image]);
      need(Object.keys(now).length===Object.keys(before).length&&Object.keys(now).every(k=>same(now[k],before[k])),"Existing live environment drifted");
      if(a["env-source"]==="file"){
        const current=readPrivateEnv(a["release-env"]||ENV_PATH);
        need(Object.keys(now).every(k=>same(now[k],current[k])),"Canonical env file drifted");
      }
      const result=executeMigration(r,{plan:latest.plan,old:latest.old,ingress:latest.ingress,stale:latest.stale,overrides:now,key,writeState,
        audit:closed=>checks.audit(latest.rows,latest.old,closed),verifyExternal:()=>checks.external(key),socketCheck:closed=>checks.connections(closed).blocking});
      console.log(JSON.stringify(result,null,2));return;
    }finally{closeSync(lock);unlinkSync(LOCK);}
  }
  const plan=releasePlan({rows,images,receipt,slot:a.slot,centralEnv,envSource:a["env-source"],connections:r.connections(),verifyKeyAvailable:Boolean(key),rollbackState:state,action});
  console.log(JSON.stringify(plan,null,2));
  if(a.mode.endsWith("plan")||a.mode==="plan")return;
  need(plan.ready,"Release blocked; resolve listed blockers before owner-approved cutover");
  need(a.confirm===plan.confirm && a.maintenance==="confirmed","Exact dry-run CONFIRM and separately approved MAINTENANCE=confirmed required");
  const lock=openSync(LOCK,"wx",0o600);
  try {
    // Recheck identity/topology and all blockers immediately after acquiring lock.
    const checkRows=r.all(), checkImages={};
    for(const id of new Set([...checkRows.map(c=>c.Image),receipt?.image].filter(Boolean)))checkImages[id]=r.lookupImage(id);
    const fresh=releasePlan({rows:checkRows,images:checkImages,receipt,slot:a.slot,centralEnv,envSource:a["env-source"],connections:r.connections(),verifyKeyAvailable:Boolean(key),rollbackState:state,action});
    need(fresh.ready&&fresh.confirm===plan.confirm,"Live topology changed; rerun dry-run");
    const current=topology(checkRows).current;
    const before=requiredOverrides(topology(rows).current,images[topology(rows).current.Image]);
    const now=requiredOverrides(current,checkImages[current.Image]);
    need(JSON.stringify(Object.keys(now).sort())===JSON.stringify(Object.keys(before).sort())&&Object.keys(now).every(k=>same(now[k],before[k])),"Live environment drifted after confirmation");
    if(a["env-source"]==="file"){
      const reread=readPrivateEnv(a["release-env"]||ENV_PATH);
      need(Object.keys(now).every(k=>same(reread[k],centralEnv[k])),"Canonical env file drifted after confirmation");
    }
    const result=action==="apply"?executeApply(r,{plan:fresh,source:current,slot:a.slot,image:receipt.image,
      overrides:requiredOverrides(current,checkImages[current.Image]),key,writeState}):
      executeRollback(r,{plan:fresh,current,old:checkRows.find(c=>c.Id===state.old_id),key,writeState,state});
    console.log(JSON.stringify(result,null,2));
  } finally {closeSync(lock);unlinkSync(LOCK);}
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{main();}catch(e){console.error("CCR release blocked: "+e.message);process.exitCode=2;}
}
