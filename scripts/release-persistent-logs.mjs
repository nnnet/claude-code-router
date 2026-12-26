/** One-copy log-history migration. Guard exact current image, fixed edge, source set,
 * drain, and logical merge digest; no model generation anywhere. */
import {createHash} from "node:crypto";
import path from "node:path";
const PREFIX="claude-code-router", BASE="sha256:2ac4c3a7fe0df938062fab87bc04c730704b8ac914610c1b5929e2017c59d11d";
const SOURCE="c60be7451c86b1de7621fd643622b6aeef9276ad";
const aliases=["ccr","claude-code-router"];
const sha=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const need=(v,msg)=>{if(!v)throw Error(msg);};
const name=c=>c.Name.replace(/^\//,"");
const vol=c=>c?.Mounts?.length===1&&c.Mounts[0].Type==="volume"&&c.Mounts[0].Destination==="/data"&&c.Mounts[0].RW?c.Mounts[0].Name:null;
const sorted=a=>(a??[]).slice().sort();
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const emptyWork=a=>a&&Object.keys(a).length===13&&Object.values(a).every(x=>Number.isInteger(x)&&x===0);
const validCatalog=(actual,expected)=>actual&&expected&&actual.local===expected.local&&actual.tailscale===expected.tailscale&&actual.relay===expected.relay&&actual.local>0;
const validInternal=(actual,expected)=>actual&&expected&&["ordinary","opencodeCatalog","jcodeCatalog","opencodeUpstream","jcodeUpstream"].every(k=>actual[k]===expected[k]&&actual[k]>0)&&actual.aliases===true;
const labels=i=>i?.Config?.Labels??{};
const envNames=["CCR_DOCKER_SYNC_PUBLIC_ENDPOINT","CCR_GATEWAY_CORE_PORT","CCR_NO_GATEWAY","CCR_PUBLIC_BASE_URL","CCR_WEB_ALLOWED_ORIGINS","CCR_WEB_AUTH_TOKEN","CCR_WEB_AUTH_TOKEN_QUERY"].sort();
const stateIdentity=c=>({id:c.Id,name:name(c),image:c.Image,volume:vol(c)});
export function historyReleasePlan({rows,state,slot,receipt,candidate,net,relays,activity,connections,external,internal,merge,overrideNames,keysAvailable}){
 const blockers=[],active=rows.filter(c=>c.State?.Running),current=active[0],edge=state?.network_repair;
 const network=current?.HostConfig?.NetworkMode, endpoint=current?.NetworkSettings?.Networks?.[network];
 const fixed=endpoint?.IPAMConfig?.IPv4Address;
 const privateIP=fixed&&fixed.split(".").slice(0,3).join(".")+".253";
 const sources=sorted([...new Set(rows.map(vol).filter(v=>v&&v!==vol(current)))]);
 if(active.length!==1||current?.Id!==state?.new_id||current?.Image!==BASE||state?.phase!=="legacy-migrated"||name(current??{Name:""})!==PREFIX+"-blue"||current.State.Health?.Status!=="healthy"||vol(current)!==state.volume)blockers.push("Exact healthy migrated CCR blue must be the sole running instance");
 if(slot!=="green"||rows.some(c=>name(c)===PREFIX+"-green"))blockers.push("Target canonical green slot must not already exist");
 if(!edge||!fixed||fixed!==edge.ip||endpoint.IPAddress!==fixed||!same(sorted(endpoint.Aliases),aliases)||network!==edge.network||network!==net?.Name||net?.Driver!=="bridge"||!net.IPAM?.Config?.some(x=>x.Subnet===fixed.split(".").slice(0,3).join(".")+".0/24"&&x.Gateway!==privateIP)||Object.values(net?.Containers??{}).some(e=>e.IPv4Address?.split("/")[0]===privateIP))blockers.push("Exact fixed edge / private test address not verified");
 if(!relays?.valid||relays.desired!==fixed||relays.ids?.length!==3||!validInternal(internal,edge?.internal))blockers.push("Existing internal relay route baseline differs");
 if(!validCatalog(external,state?.external))blockers.push("External catalogue baseline differs");
 if(!keysAvailable||!same(sorted(overrideNames),envNames))blockers.push("Existing verification keys or exact source environment invalid");
 if(!emptyWork(activity)||connections!==0)blockers.push("Active request/task/client or incomplete drain audit");
 if(receipt?.base_image!==BASE||receipt?.source!==SOURCE||candidate?.Id!==receipt?.image||labels(candidate)["ccr.release.logs.base"]!==SOURCE||labels(candidate)["ccr.release.logs.revision"]!==receipt?.revision||!receipt?.nginx_syntax||!receipt?.entrypoint_syntax||!receipt?.bundles?.["server.js"]||!receipt?.bundles?.["request-log-worker.js"]||!candidate?.Config?.Env?.includes("CCR_REQUEST_LOG_RETENTION_DAYS=0"))blockers.push("Prepared immutable history image proof invalid");
 if(!sources.length||rows.some(c=>!vol(c)))blockers.push("Historical named volume set differs");
 if(!merge||merge.ready!==true||typeof merge.confirm!=="string"||!/^[a-f0-9]{64}$/.test(merge.confirm))blockers.push("Logical history merge plan is not ready");
 const plan={action:"history",slot,current:current?stateIdentity(current):null,candidate:receipt?.image??null,image_revision:receipt?.revision??null,
   sources:rows.map(stateIdentity).sort((a,b)=>a.id.localeCompare(b.id)),source_volumes:sources,target_volume:vol(current),network,fixed,privateIP,aliases,relay_ids:relays?.ids,
   activity,connections,external,internal,merge:merge??null,override_names:sorted(overrideNames),blockers,ready:blockers.length===0};
 return {...plan,confirm:sha(plan)};
}
export function executeHistoryRelease(r,{plan,current,state,key,overrides,writeState,audit,socketCheck,archive,mergeApply,mergeRestore,mergeVerify,verifyFiles,verifyExternal,verifyInternal,networkProof}){
 need(plan.ready,"History release plan blocked");
 need(socketCheck(false)===0&&emptyWork(audit()),"Activity changed before stop; no history release");
 let stopped=false,networkChanged=false,mergeStarted=false,nextId=null;
 const stableSource=structuredClone(current);
 try{
   r.stop(current.Id);stopped=true;r.ensureNone();
   need(socketCheck(true)===0,"Connections remain after admission closed");
   const archived=archive();need(archived.archives>0,"No service archive proof");
   mergeStarted=true;const merged=mergeApply();
   need(merged&&merged.verified===true,"Offline history backup/merge proof missing");
   r.disconnectNetwork(plan.network,current.Id);networkChanged=true;
   const privateSource={...stableSource,NetworkSettings:{Networks:{[plan.network]:{IPAMConfig:{IPv4Address:plan.privateIP},Aliases:[]}}}};
   nextId=r.launch({source:privateSource,slot:plan.slot,image:plan.candidate,overrides,publicPort:false,operationId:plan.confirm,runtimeLogs:true});
   r.verify(nextId,key,false);verifyFiles(nextId);mergeVerify();
   r.stop(nextId);r.remove(nextId);nextId=null;r.ensureNone();
   nextId=r.launch({source:stableSource,slot:plan.slot,image:plan.candidate,overrides,publicPort:true,operationId:plan.confirm,runtimeLogs:true});
   r.verify(nextId,key,true);verifyFiles(nextId);mergeVerify();
   const endpoint=networkProof(nextId);need(endpoint.ip===plan.fixed&&same(sorted(endpoint.aliases),plan.aliases),"Fixed CCR edge differs");
   const external=verifyExternal(),internal=verifyInternal();
   need(validCatalog(external,plan.external)&&validInternal(internal,plan.internal),"External or internal catalogue differs");
   need(r.active().length===1&&r.active()[0].Id===nextId,"Exactly one new CCR must serve");
   const next={phase:"history-live",old_id:current.Id,old_image:current.Image,new_id:nextId,new_image:plan.candidate,volume:plan.target_volume,slot:plan.slot,external,
      network_repair:{network:plan.network,ip:plan.fixed,aliases:plan.aliases,internal},previous_migration:state,history:{merge:merged,archive:archived,plan:plan.confirm}};
   writeState(next);return next;
 }catch(error){
   const candidate=r.all().find(c=>c.Image===plan.candidate&&(nextId?c.Id===nextId:name(c)===PREFIX+"-"+plan.slot&&c.Config?.Labels?.["ccr.release.operation"]===plan.confirm));
   if(candidate){if(candidate.State.Running)r.stop(candidate.Id);r.remove(candidate.Id);}
   if(stopped||!r.get(current.Id).State.Running){
     // The old binary prunes history. Restore exact verified pre-merge backup
     // before starting it; restore errors must never start that binary.
     if(mergeStarted)mergeRestore();
     if(networkChanged||!r.get(current.Id).NetworkSettings?.Networks?.[plan.network]){
       const attached=r.get(current.Id).NetworkSettings?.Networks?.[plan.network];if(attached)r.disconnectNetwork(plan.network,current.Id);
       r.connectNetwork(plan.network,current.Id,plan.fixed,plan.aliases);
     }
     r.ensureNone();r.start(current.Id);r.verify(current.Id,key,true);
     const proof=networkProof(current.Id);need(proof.ip===plan.fixed&&same(sorted(proof.aliases),plan.aliases),"Rollback fixed edge differs");
     need(validCatalog(verifyExternal(),plan.external)&&validInternal(verifyInternal(),plan.internal),"Rollback routes failed");
   }
   throw error;
 }
}

/** Recurring canonical retention-only release, retaining the exact prior slot,
 * no inherited legacy serving copies or changes to operational archives. */
export function retentionReleasePlan({rows,state,slot,receipt,candidate,baseImage,targetImage,net,relays,activity,connections,external,internal,compact,overrideNames,keysAvailable}){
 const blockers=[],active=rows.filter(c=>c.State?.Running),current=active[0],edge=state?.network_repair;
 const network=current?.HostConfig?.NetworkMode, endpoint=current?.NetworkSettings?.Networks?.[network], fixed=endpoint?.IPAMConfig?.IPv4Address;
 const privateIP=fixed&&fixed.split(".").slice(0,3).join(".")+".253";
 const target=rows.find(c=>name(c)===PREFIX+"-"+slot);
 const legacyTarget=state?.phase==="history-live";
 const retainedName=PREFIX+(legacyTarget?"-history-":"-retired-")+slot;
 const reusable=["history-live","retention-live","retention-rolled-back"].includes(state?.phase);
 if(!reusable||active.length!==1||current?.Id!==state?.new_id||current?.Image!==state?.new_image||name(current??{Name:""})!==PREFIX+"-"+state?.slot||current.State.Health?.Status!=="healthy"||vol(current)!==state.volume)blockers.push("Exact healthy canonical source must be the sole running CCR");
 if(!["blue","green"].includes(slot)||slot===state?.slot||!target||target.Id!==state?.old_id||target.Image!==state?.old_image||target.State.Running||vol(target)!==state?.volume||Object.keys(target.NetworkSettings?.Networks??{}).length||rows.some(c=>name(c)===retainedName))blockers.push("Exact stopped target rollback identity / free retained name required");
 if(!edge||!fixed||fixed!==edge.ip||endpoint.IPAddress!==fixed||!same(sorted(endpoint.Aliases),aliases)||network!==edge.network||network!==net?.Name||net?.Driver!=="bridge"||!net.IPAM?.Config?.some(x=>x.Subnet===fixed.split(".").slice(0,3).join(".")+".0/24"&&x.Gateway!==privateIP)||Object.values(net?.Containers??{}).some(e=>e.IPv4Address?.split("/")[0]===privateIP))blockers.push("Exact fixed edge / private test address not verified");
 if(!relays?.valid||relays.desired!==fixed||relays.ids?.length!==3||!validInternal(internal,edge?.internal)||!validCatalog(external,state?.external))blockers.push("Existing internal/external route baseline differs");
 if(!keysAvailable||!same(sorted(overrideNames),envNames))blockers.push("Existing verification keys or exact source environment invalid");
 if(!emptyWork(activity)||connections!==0)blockers.push("Active request/task/client or incomplete drain audit");
 const baseEnv=Object.fromEntries((baseImage?.Config?.Env??[]).map(x=>[x.split("=",1)[0],x.slice(x.indexOf("=")+1)]));
 const candidateEnv=Object.fromEntries((candidate?.Config?.Env??[]).map(x=>[x.split("=",1)[0],x.slice(x.indexOf("=")+1)]));
 if(receipt?.base_image!==current?.Image||candidate?.Id!==receipt?.image||labels(candidate)["ccr.release.retention.base"]!==current?.Image||labels(candidate)["ccr.release.retention.revision"]!==receipt?.revision||!receipt?.same_runtime_layers||receipt?.retention_days!==3||receipt?.timezone!=="UTC"||!same(baseImage?.RootFS?.Layers,candidate?.RootFS?.Layers)||!same(baseImage?.Config?.Entrypoint,candidate?.Config?.Entrypoint)||!same(Object.entries(candidateEnv).sort(),Object.entries({...baseEnv,CCR_REQUEST_LOG_RETENTION_DAYS:"3"}).sort()))blockers.push("Prepared retention-only immutable image, identical runtime layers and env policy required");
 if(!legacyTarget&&(!targetImage||!labels(targetImage)["ccr.release.logs.revision"]))blockers.push("Reused target does not have persistent stream proof");
 if(!compact||compact.ready!==true||typeof compact.confirm!=="string"||!/^[a-f0-9]{64}$/.test(compact.confirm))blockers.push("Three-day retention/compact plan not ready");
 const plan={action:"retention",slot,current:current?stateIdentity(current):null,target:target?stateIdentity(target):null,retainedName,preserveTarget:legacyTarget,
  candidate:receipt?.image??null,image_revision:receipt?.revision??null,target_volume:vol(current),network,fixed,privateIP,aliases,relay_ids:relays?.ids,
  activity,connections,external,internal,compact:compact??null,override_names:sorted(overrideNames),blockers,ready:blockers.length===0};
 return {...plan,confirm:sha(plan)};
}
export function executeRetentionRelease(r,{plan,current,target,state,key,overrides,writeState,audit,socketCheck,compactApply,compactRestore,compactVerify,verifyFiles,verifyExternal,verifyInternal,networkProof}){
 need(plan.ready,"Retention release plan blocked");
 need(socketCheck(false)===0&&emptyWork(audit()),"Activity changed before stop; no retention release");
 let stopped=false,networkChanged=false,compactStarted=false,renamed=false,nextId=null;
 const stableSource=structuredClone(current),targetName=name(target);
 try{
   r.stop(current.Id);stopped=true;r.ensureNone();
   need(socketCheck(true)===0,"Connections remain after admission closed");
   compactStarted=true;const compacted=compactApply();need(compacted?.verified===true,"Offline history backup/compact proof missing");
   r.rename(target.Id,plan.retainedName);renamed=true;
   r.disconnectNetwork(plan.network,current.Id);networkChanged=true;
   const privateSource={...stableSource,NetworkSettings:{Networks:{[plan.network]:{IPAMConfig:{IPv4Address:plan.privateIP},Aliases:[]}}}};
   nextId=r.launch({source:privateSource,slot:plan.slot,image:plan.candidate,overrides,publicPort:false,operationId:plan.confirm,runtimeLogs:true});
   r.verify(nextId,key,false);verifyFiles(nextId);compactVerify();
   r.stop(nextId);r.remove(nextId);nextId=null;r.ensureNone();
   nextId=r.launch({source:stableSource,slot:plan.slot,image:plan.candidate,overrides,publicPort:true,operationId:plan.confirm,runtimeLogs:true});
   r.verify(nextId,key,true);verifyFiles(nextId);compactVerify();
   const endpoint=networkProof(nextId);need(endpoint.ip===plan.fixed&&same(sorted(endpoint.aliases),plan.aliases),"Fixed CCR edge differs");
   const external=verifyExternal(),internal=verifyInternal();
   need(validCatalog(external,plan.external)&&validInternal(internal,plan.internal),"External/internal catalogue differs");
   need(r.active().length===1&&r.active()[0].Id===nextId,"Exactly one new CCR must serve");
   // The migrated historical source is never removed. On later canonical recycling,
   // the retired slot's persistent journals and named volume were independently
   // verified; its image remains available. Only the now-obsolete stopped container
   // is removed, with no -v or image removal. The current predecessor is rollback.
   const next={phase:"retention-live",old_id:current.Id,old_image:current.Image,new_id:nextId,new_image:plan.candidate,volume:plan.target_volume,slot:plan.slot,external,
      network_repair:{network:plan.network,ip:plan.fixed,aliases:plan.aliases,internal},previous_migration:state,
      retention:{days:3,timezone:"UTC",compact:compacted,plan:plan.confirm,retired_target:{...plan.target,name:plan.retainedName,preserved:true}}};
   writeState(next);
   // Recycle only the proven persistent, obsolete stopped target. A cleanup
   // failure cannot invalidate the already verified live receipt.
   if(!plan.preserveTarget){try{r.remove(target.Id);next.retention.retired_target.preserved=false;writeState(next);}catch{}}
   return next;
 }catch(error){
   const candidate=r.all().find(c=>c.Image===plan.candidate&&(nextId?c.Id===nextId:name(c)===PREFIX+"-"+plan.slot&&c.Config?.Labels?.["ccr.release.operation"]===plan.confirm));
   if(candidate){if(candidate.State.Running)r.stop(candidate.Id);r.remove(candidate.Id);}
   if(stopped||!r.get(current.Id).State.Running){
     if(compactStarted)compactRestore();
     if(renamed)r.rename(target.Id,targetName);
     if(networkChanged||!r.get(current.Id).NetworkSettings?.Networks?.[plan.network]){
       const attached=r.get(current.Id).NetworkSettings?.Networks?.[plan.network];if(attached)r.disconnectNetwork(plan.network,current.Id);
       r.connectNetwork(plan.network,current.Id,plan.fixed,plan.aliases);
     }
     r.ensureNone();r.start(current.Id);r.verify(current.Id,key,true);
     const proof=networkProof(current.Id);need(proof.ip===plan.fixed&&same(sorted(proof.aliases),plan.aliases),"Rollback fixed edge differs");
     need(validCatalog(verifyExternal(),plan.external)&&validInternal(verifyInternal(),plan.internal),"Rollback routes failed");
   }
   throw error;
 }
}

/** After successful release, rollback only compatible application code on the
 * same retained data; never restore a stale historical snapshot over new traffic. */
export function retentionRollbackPlan({rows,state,slot,oldImage,net,relays,activity,connections,external,internal,compact,keysAvailable}){
 const blockers=[],active=rows.filter(c=>c.State?.Running),current=active[0],old=rows.find(c=>c.Id===state?.old_id),edge=state?.network_repair;
 const network=current?.HostConfig?.NetworkMode, endpoint=current?.NetworkSettings?.Networks?.[network], fixed=endpoint?.IPAMConfig?.IPv4Address;
 if(state?.phase!=="retention-live"||active.length!==1||current?.Id!==state?.new_id||current?.Image!==state?.new_image||name(current??{Name:""})!==PREFIX+"-"+state?.slot||current.State.Health?.Status!=="healthy"||vol(current)!==state.volume)blockers.push("Exact retention-live slot must be sole healthy source");
 if(!old||slot===state?.slot||name(old)!==PREFIX+"-"+slot||old.Image!==state?.old_image||old.State.Running||vol(old)!==state?.volume||Object.keys(old.NetworkSettings?.Networks??{}).length||!oldImage?.Config?.Env?.some(x=>x==="CCR_REQUEST_LOG_RETENTION_DAYS=0"||x==="CCR_REQUEST_LOG_RETENTION_DAYS=3"))blockers.push("Exact compatible stopped predecessor required; pruning legacy binary forbidden");
 if(!edge||fixed!==edge.ip||endpoint?.IPAddress!==fixed||!same(sorted(endpoint?.Aliases),aliases)||network!==edge.network||network!==net?.Name||!relays?.valid||relays.desired!==fixed||!validInternal(internal,edge.internal)||!validCatalog(external,state?.external))blockers.push("Stable internal/external route baseline differs");
 if(!emptyWork(activity)||connections!==0||!keysAvailable)blockers.push("Activity or key/drain guard failed");
 if(!compact?.ready||!/^[a-f0-9]{64}$/.test(compact.confirm??""))blockers.push("Current logical request/accounting proof missing");
 const plan={action:"retention-rollback",slot,current:current?stateIdentity(current):null,old:old?stateIdentity(old):null,network,fixed,aliases,activity,connections,external,internal,compact,ready:blockers.length===0,blockers};
 return {...plan,confirm:sha(plan)};
}
export function executeRetentionRollback(r,{plan,current,old,state,key,audit,socketCheck,verifyExternal,verifyInternal,networkProof,verifyLogical,writeState}){
 need(plan.ready,"Retention rollback blocked");
 need(socketCheck(false)===0&&emptyWork(audit()),"Activity changed before rollback stop");
 let stopped=false,networkChanged=false;
 try{
   r.stop(current.Id);stopped=true;r.ensureNone();need(socketCheck(true)===0,"Connections remain after admission closed");
   r.disconnectNetwork(plan.network,current.Id);networkChanged=true;
   r.connectNetwork(plan.network,old.Id,plan.fixed,plan.aliases);r.start(old.Id);r.verify(old.Id,key,true);
   const endpoint=networkProof(old.Id);need(endpoint.ip===plan.fixed&&same(sorted(endpoint.aliases),plan.aliases),"Rollback fixed edge differs");
   const external=verifyExternal(),internal=verifyInternal();
   need(validCatalog(external,plan.external)&&validInternal(internal,plan.internal),"Rollback routes failed");
   verifyLogical();
   const next={...state,phase:"retention-rolled-back",slot:plan.slot,new_id:old.Id,new_image:old.Image,old_id:current.Id,old_image:current.Image,external,
     network_repair:{network:plan.network,ip:plan.fixed,aliases:plan.aliases,internal},previous_migration:state};
   writeState(next);return next;
 }catch(error){
   if(stopped||!r.get(current.Id).State.Running){
     if(r.get(old.Id).State.Running)r.stop(old.Id);
     if(r.get(old.Id).NetworkSettings?.Networks?.[plan.network])r.disconnectNetwork(plan.network,old.Id);
     if(networkChanged||!r.get(current.Id).NetworkSettings?.Networks?.[plan.network]){
       if(r.get(current.Id).NetworkSettings?.Networks?.[plan.network])r.disconnectNetwork(plan.network,current.Id);
       r.connectNetwork(plan.network,current.Id,plan.fixed,plan.aliases);
     }
     r.ensureNone();r.start(current.Id);r.verify(current.Id,key,true);
     need(validCatalog(verifyExternal(),plan.external)&&validInternal(verifyInternal(),plan.internal),"Rollback recovery routes failed");
   }
   throw error;
 }
}
