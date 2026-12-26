import test from "node:test";
import assert from "node:assert/strict";
import {historyReleasePlan,executeHistoryRelease} from "../../scripts/release-persistent-logs.mjs";
const base="sha256:2ac4c3a7fe0df938062fab87bc04c730704b8ac914610c1b5929e2017c59d11d",source="c60be7451c86b1de7621fd643622b6aeef9276ad",newImage="sha256:"+"a".repeat(64),network="net",ip="10.100.2.3";
const aliases=["ccr","claude-code-router"],external={local:74,tailscale:74,relay:74},internal={ordinary:74,opencodeCatalog:6,jcodeCatalog:1,opencodeUpstream:74,jcodeUpstream:74,aliases:true};
const activity=Object.fromEntries(["requestPending","appSockets","admissionPending","rawPending","swarmTasks","swarmRuns","t3Runs","t3Attempts","t3Sessions","t3Requests","t3Turns","t3Workflows","legacyClients"].map(k=>[k,0]));
const overrideNames=["CCR_DOCKER_SYNC_PUBLIC_ENDPOINT","CCR_GATEWAY_CORE_PORT","CCR_NO_GATEWAY","CCR_PUBLIC_BASE_URL","CCR_WEB_ALLOWED_ORIGINS","CCR_WEB_AUTH_TOKEN","CCR_WEB_AUTH_TOKEN_QUERY"];
const mount=v=>[{Type:"volume",Name:v,Destination:"/data",RW:true}];
const edge={IPAddress:ip,Aliases:aliases,IPAMConfig:{IPv4Address:ip}};
function fixture(){
 const current={Id:"blue",Name:"/claude-code-router-blue",Image:base,State:{Running:true,Health:{Status:"healthy"}},Mounts:mount("data"),HostConfig:{NetworkMode:network},NetworkSettings:{Networks:{[network]:structuredClone(edge)}}};
 const historic={Id:"historical",Name:"/claude-code-router-green-old",Image:base,State:{Running:false},Mounts:mount("older")};
 const rows=[current,historic],state={phase:"legacy-migrated",new_id:current.Id,volume:"data",external,network_repair:{network,ip,aliases,internal}};
 const options={rows,state,slot:"green",receipt:{base_image:base,source,image:newImage,revision:"rev",nginx_syntax:true,entrypoint_syntax:true,bundles:{"server.js":"digest","request-log-worker.js":"digest"}},candidate:{Id:newImage,Config:{Env:["CCR_REQUEST_LOG_RETENTION_DAYS=0"],Labels:{"ccr.release.logs.base":source,"ccr.release.logs.revision":"rev"}}},net:{Name:network,Driver:"bridge",IPAM:{Config:[{Subnet:"10.100.2.0/24",Gateway:"10.100.2.1"}]},Containers:{blue:{IPv4Address:ip+"/24"}}},relays:{valid:true,desired:ip,ids:["a","b","c"]},activity,connections:0,external,internal,merge:{ready:true,confirm:"b".repeat(64)},overrideNames,keysAvailable:true};
 return {current,historic,rows,state,options};
}
test("history plan fails closed on active tasks, drift, existing slot, occupied private edge or missing merge",()=>{
 const f=fixture();assert.equal(historyReleasePlan(f.options).ready,true);
 for(const extra of [{activity:{...activity,t3Runs:1}},{connections:1},{merge:null},{keysAvailable:false},{slot:"blue"},{internal:{...internal,ordinary:0}},{net:{...f.options.net,Containers:{...f.options.net.Containers,x:{IPv4Address:"10.100.2.253/24"}}}},{rows:[...f.rows,{...f.current,Id:"green",Name:"/claude-code-router-green",State:{Running:false}}]}])assert.equal(historyReleasePlan({...f.options,...extra}).ready,false);
});
function scenario(failure=""){
 const f=fixture(),calls=[],active=()=>f.rows.filter(c=>c.State.Running),get=id=>f.rows.find(c=>c.Id===id);let launches=0;
 const r={all:()=>f.rows,active,get,ensureNone:()=>assert.equal(active().length,0),
  stop(id){calls.push("stop:"+id);get(id).State.Running=false;},remove(id){assert.equal(get(id).State.Running,false);f.rows.splice(f.rows.indexOf(get(id)),1);},
  disconnectNetwork(net,id){assert.equal(get(id).State.Running,false);delete get(id).NetworkSettings.Networks[net];},
  connectNetwork(net,id,address,a){assert.equal(get(id).State.Running,false);get(id).NetworkSettings.Networks[net]={IPAddress:address,Aliases:a};},
  start(id){r.ensureNone();calls.push("start:"+id);get(id).State.Running=true;},
  launch({source,slot,image,publicPort,runtimeLogs}){r.ensureNone();assert.equal(runtimeLogs,true);const id="next"+(++launches),e=source.NetworkSettings.Networks[network];assert.equal(e.IPAMConfig.IPv4Address,publicPort?ip:"10.100.2.253");assert.deepEqual(e.Aliases,publicPort?aliases:[]);calls.push("launch:"+publicPort);f.rows.push({...source,Name:"/claude-code-router-"+slot,Id:id,Image:image,State:{Running:true},NetworkSettings:{Networks:{[network]:{IPAddress:e.IPAMConfig.IPv4Address,Aliases:e.Aliases}}}});return id;},
  verify(id){calls.push("verify:"+id);if(failure===id)throw Error("synthetic health failure");}};
 const o={plan:historyReleasePlan(f.options),current:f.current,state:f.state,key:"fake",overrides:{},writeState:()=>calls.push("receipt"),audit:()=>activity,socketCheck:()=>failure==="busy"?1:0,
  archive:()=>{calls.push("archive");assert.equal(active().length,0);if(failure==="archive")throw Error("synthetic archive failure");return {archives:7};},
  mergeApply:()=>{calls.push("merge");assert.equal(active().length,0);if(failure==="merge")throw Error("synthetic merge failure");return {verified:true};},
  mergeRestore:()=>{calls.push("restore");assert.equal(active().length,0);},mergeVerify:()=>calls.push("verify-merge"),verifyFiles:()=>calls.push("verify-files"),
  verifyExternal:()=>external,verifyInternal:()=>internal,networkProof:id=>({ip:get(id).NetworkSettings.Networks[network].IPAddress,aliases:get(id).NetworkSettings.Networks[network].Aliases})};
 return {r,o,f,calls,active};
}
test("retention and immutable logs verified before stable address opens, no overlapping CCR",()=>{
 const x=scenario();const result=executeHistoryRelease(x.r,x.o);
 assert.deepEqual(x.calls,["stop:blue","archive","merge","launch:false","verify:next1","verify-files","verify-merge","stop:next1","launch:true","verify:next2","verify-files","verify-merge","receipt"]);
 assert.equal(x.active().length,1);assert.equal(result.phase,"history-live");
 assert.equal(x.f.current.NetworkSettings.Networks[network],undefined);
});
test("drain, archive, merge, private or public candidate failure rolls back exact source + stable route",()=>{
 for(const failure of ["busy","archive","merge","next1","next2"]){
   const x=scenario(failure);assert.throws(()=>executeHistoryRelease(x.r,x.o),/Activity changed|synthetic/);
   assert.equal(x.active().length,1);assert.equal(x.active()[0].Id,"blue");assert.equal(x.f.current.NetworkSettings.Networks[network].IPAddress,ip);
   if(["merge","next1","next2"].includes(failure))assert.ok(x.calls.indexOf("restore")<x.calls.indexOf("start:blue"));
   if(failure==="busy")assert.deepEqual(x.calls,[]);
 }
});
test("failed rollback restore never starts pruning binary",()=>{
 const x=scenario("next1");x.o.mergeRestore=()=>{throw Error("snapshot could not restore");};
 assert.throws(()=>executeHistoryRelease(x.r,x.o),/snapshot could not restore/);assert.equal(x.active().length,0);
});
