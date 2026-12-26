import test from "node:test";
import assert from "node:assert/strict";
import {retentionReleasePlan,executeRetentionRelease,retentionRollbackPlan,executeRetentionRollback} from "../../scripts/release-persistent-logs.mjs";
const prefix="claude-code-router",base="sha256:"+"a".repeat(64),candidateId="sha256:"+"b".repeat(64),prior="sha256:"+"c".repeat(64),network="net",ip="10.100.2.3",aliases=["ccr","claude-code-router"];
const external={local:74,tailscale:74,relay:74},internal={ordinary:74,opencodeCatalog:6,jcodeCatalog:1,opencodeUpstream:74,jcodeUpstream:74,aliases:true};
const activity=Object.fromEntries(["requestPending","appSockets","admissionPending","rawPending","swarmTasks","swarmRuns","t3Runs","t3Attempts","t3Sessions","t3Requests","t3Turns","t3Workflows","legacyClients"].map(k=>[k,0]));
const overrideNames=["CCR_DOCKER_SYNC_PUBLIC_ENDPOINT","CCR_GATEWAY_CORE_PORT","CCR_NO_GATEWAY","CCR_PUBLIC_BASE_URL","CCR_WEB_ALLOWED_ORIGINS","CCR_WEB_AUTH_TOKEN","CCR_WEB_AUTH_TOKEN_QUERY"];
const mount=[{Type:"volume",Name:"data",Destination:"/data",RW:true}],edge={IPAddress:ip,Aliases:aliases,IPAMConfig:{IPv4Address:ip}};
const baseImage={Id:base,RootFS:{Layers:["same"]},Config:{Entrypoint:["node","entrypoint"],Env:["A=1","CCR_REQUEST_LOG_RETENTION_DAYS=0"],Labels:{"ccr.release.logs.revision":"logs"}}};
const candidate={Id:candidateId,RootFS:baseImage.RootFS,Config:{...baseImage.Config,Env:["A=1","CCR_REQUEST_LOG_RETENTION_DAYS=3"],Labels:{"ccr.release.retention.base":base,"ccr.release.retention.revision":"rev","ccr.release.logs.revision":"logs"}}};
function fixture(){
 const current={Id:"green",Name:"/"+prefix+"-green",Image:base,State:{Running:true,Health:{Status:"healthy"}},Mounts:mount,HostConfig:{NetworkMode:network},NetworkSettings:{Networks:{[network]:structuredClone(edge)}}};
 const target={Id:"oldblue",Name:"/"+prefix+"-blue",Image:prior,State:{Running:false},Mounts:mount,NetworkSettings:{Networks:{}}};
 const rows=[current,target],state={phase:"history-live",new_id:current.Id,new_image:base,old_id:target.Id,old_image:prior,slot:"green",volume:"data",external,network_repair:{network,ip,aliases,internal}};
 const options={rows,state,slot:"blue",receipt:{base_image:base,image:candidateId,revision:"rev",same_runtime_layers:true,retention_days:3,timezone:"UTC"},candidate,baseImage,targetImage:null,net:{Name:network,Driver:"bridge",IPAM:{Config:[{Subnet:"10.100.2.0/24",Gateway:"10.100.2.1"}]},Containers:{green:{IPv4Address:ip+"/24"}}},relays:{valid:true,desired:ip,ids:["a","b","c"]},activity,connections:0,external,internal,compact:{ready:true,confirm:"b".repeat(64)},overrideNames,keysAvailable:true};
 return {current,target,rows,state,options};
}
test("retention plan exact immutable same-runtime policy, stopped target, no activity and preserved legacy blue",()=>{
 const f=fixture(),p=retentionReleasePlan(f.options);assert.equal(p.ready,true);assert.equal(p.retainedName,prefix+"-history-blue");assert.equal(p.preserveTarget,true);
 for(const extra of [{activity:{...activity,t3Runs:1}},{connections:1},{compact:null},{keysAvailable:false},{slot:"green"},{candidate:{...candidate,RootFS:{Layers:["changed"]}}},{rows:[...f.rows,{...f.target,Id:"existing-history",Name:"/"+prefix+"-history-blue"}]},{receipt:{...f.options.receipt,retention_days:2}}])assert.equal(retentionReleasePlan({...f.options,...extra}).ready,false);
});
function scenario(failure=""){
 const f=fixture(),calls=[],active=()=>f.rows.filter(c=>c.State.Running),get=id=>f.rows.find(c=>c.Id===id);let launches=0,saved=null;
 const r={all:()=>f.rows,active,get,ensureNone:()=>assert.equal(active().length,0),
  stop(id){calls.push("stop:"+id);get(id).State.Running=false;},remove(id){assert.equal(get(id).State.Running,false);calls.push("remove:"+id);f.rows.splice(f.rows.indexOf(get(id)),1);},
  rename(id,n){assert.equal(get(id).State.Running,false);assert.ok(!f.rows.some(c=>c.Name==="/"+n));calls.push("rename:"+n);get(id).Name="/"+n;},
  disconnectNetwork(net,id){assert.equal(get(id).State.Running,false);delete get(id).NetworkSettings.Networks[net];},
  connectNetwork(net,id,address,a){assert.equal(get(id).State.Running,false);get(id).NetworkSettings.Networks[net]={IPAddress:address,Aliases:a,IPAMConfig:{IPv4Address:address}};},
  start(id){r.ensureNone();calls.push("start:"+id);get(id).State.Running=true;},
  launch({source,slot,image,publicPort,runtimeLogs}){r.ensureNone();assert.equal(runtimeLogs,true);const id="next"+(++launches),e=source.NetworkSettings.Networks[network];assert.equal(e.IPAMConfig.IPv4Address,publicPort?ip:"10.100.2.253");assert.deepEqual(e.Aliases,publicPort?aliases:[]);calls.push("launch:"+publicPort);f.rows.push({...source,Name:"/"+prefix+"-"+slot,Id:id,Image:image,State:{Running:true,Health:{Status:"healthy"}},NetworkSettings:{Networks:{[network]:{IPAddress:e.IPAMConfig.IPv4Address,IPAMConfig:e.IPAMConfig,Aliases:e.Aliases}}}});return id;},
  verify(id){calls.push("verify:"+id);if(failure===id)throw Error("synthetic health failure");}};
 const o={plan:retentionReleasePlan(f.options),current:f.current,target:f.target,state:f.state,key:"fake",overrides:{},writeState:s=>{calls.push("receipt");saved=s;},audit:()=>activity,socketCheck:()=>failure==="busy"?1:0,
  compactApply:()=>{calls.push("compact");assert.equal(active().length,0);if(failure==="compact")throw Error("synthetic compact failure");return {verified:true};},
  compactRestore:()=>{calls.push("restore");assert.equal(active().length,0);},compactVerify:()=>calls.push("verify-compact"),verifyFiles:()=>calls.push("verify-files"),
  verifyExternal:()=>external,verifyInternal:()=>internal,networkProof:id=>({ip:get(id).NetworkSettings.Networks[network].IPAddress,aliases:get(id).NetworkSettings.Networks[network].Aliases})};
 return {r,o,f,calls,active,saved:()=>saved};
}
test("compact backup precedes candidate; retired legacy blue retained; fixed edge transferred with one active",()=>{
 const x=scenario();const result=executeRetentionRelease(x.r,x.o);
 assert.deepEqual(x.calls,["stop:green","compact","rename:"+prefix+"-history-blue","launch:false","verify:next1","verify-files","verify-compact","stop:next1","remove:next1","launch:true","verify:next2","verify-files","verify-compact","receipt"]);
 assert.equal(x.active().length,1);assert.equal(result.phase,"retention-live");assert.equal(x.f.target.Name,"/"+prefix+"-history-blue");assert.equal(x.f.current.NetworkSettings.Networks[network],undefined);
});
test("drain, compaction, private/public candidate failure recovers exact source and historical name",()=>{
 for(const failure of ["busy","compact","next1","next2"]){
   const x=scenario(failure);assert.throws(()=>executeRetentionRelease(x.r,x.o),/Activity changed|synthetic/);
   assert.equal(x.active().length,1);assert.equal(x.active()[0].Id,"green");assert.equal(x.f.current.NetworkSettings.Networks[network].IPAddress,ip);assert.equal(x.f.target.Name,"/"+prefix+"-blue");
   if(failure!=="busy")assert.ok(x.calls.indexOf("restore")<x.calls.indexOf("start:green"));
 }
});
test("restore failure blocks old active to avoid destructive startup",()=>{
 const x=scenario("next1");x.o.compactRestore=()=>{throw Error("snapshot could not restore");};
 assert.throws(()=>executeRetentionRelease(x.r,x.o),/snapshot could not restore/);assert.equal(x.active().length,0);
});
test("successful release code rollback keeps current data, compatible former Green restored and static edge moved",()=>{
 const x=scenario();const state=executeRetentionRelease(x.r,x.o),current=x.active()[0],old=x.f.current;
 const options={...x.f.options,rows:x.f.rows,state,slot:"green",oldImage:baseImage};
 const plan=retentionRollbackPlan(options);assert.equal(plan.ready,true);
 assert.equal(retentionRollbackPlan({...options,oldImage:{Config:{Env:["CCR_REQUEST_LOG_RETENTION_DAYS=1"]}}}).ready,false);
 const result=executeRetentionRollback(x.r,{plan,current,old,state,key:"fake",audit:()=>activity,socketCheck:()=>0,verifyExternal:()=>external,verifyInternal:()=>internal,networkProof:x.o.networkProof,verifyLogical:()=>x.calls.push("verify-logical"),writeState:()=>{}});
 assert.equal(result.phase,"retention-rolled-back");assert.equal(x.active()[0].Id,old.Id);assert.equal(old.NetworkSettings.Networks[network].IPAddress,ip);assert.ok(x.calls.includes("verify-logical"));
});
test("failed rollback restores current compatible instance same fixed address",()=>{
 const x=scenario();const state=executeRetentionRelease(x.r,x.o),current=x.active()[0],old=x.f.current;
 const plan=retentionRollbackPlan({...x.f.options,rows:x.f.rows,state,slot:"green",oldImage:baseImage});assert.equal(plan.ready,true);
 assert.throws(()=>executeRetentionRollback(x.r,{plan,current,old,state,key:"fake",audit:()=>activity,socketCheck:()=>0,verifyExternal:()=>external,verifyInternal:()=>internal,networkProof:x.o.networkProof,verifyLogical:()=>{throw Error("synthetic history mismatch");},writeState:()=>{}}),/history mismatch/);
 assert.equal(x.active()[0].Id,current.Id);assert.equal(current.NetworkSettings.Networks[network].IPAddress,ip);
});
test("future canonical target recycling is deterministic, historical source remains and immediate predecessor is rollback",()=>{
 const x=scenario();const state=executeRetentionRelease(x.r,x.o),current=x.active()[0];
 const nextImage={...candidate,Id:"sha256:"+"d".repeat(64),Config:{...candidate.Config,Labels:{...candidate.Config.Labels,"ccr.release.retention.base":candidateId,"ccr.release.retention.revision":"next"}}};
 const plan=retentionReleasePlan({...x.f.options,rows:x.f.rows,state,slot:"green",receipt:{base_image:candidateId,image:nextImage.Id,revision:"next",same_runtime_layers:true,retention_days:3,timezone:"UTC"},candidate:nextImage,baseImage:candidate,targetImage:baseImage});
 assert.equal(plan.ready,true);assert.equal(plan.preserveTarget,false);assert.equal(plan.retainedName,prefix+"-retired-green");
 const result=executeRetentionRelease(x.r,{...x.o,plan,current,target:x.f.current,state});
 assert.equal(result.phase,"retention-live");assert.equal(result.old_id,current.Id);assert.equal(result.retention.retired_target.preserved,false);
 assert.ok(x.r.all().some(c=>c.Id==="oldblue"&&c.Name==="/"+prefix+"-history-blue"));
 assert.ok(!x.r.all().some(c=>c.Id==="green"));assert.equal(x.active().length,1);assert.equal(x.active()[0].Name,"/"+prefix+"-green");
});
