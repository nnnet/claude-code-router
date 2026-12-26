import test from "node:test";
import assert from "node:assert/strict";
import {networkRepairPlan,executeNetworkRepair} from "../../scripts/repair-release-network.mjs";
const network="claude-code-router_default",prefix="claude-code-router",image="sha256:"+"a".repeat(64),aliases=["ccr","claude-code-router"];
const activity=Object.fromEntries(["requestPending","appSockets","admissionPending","rawPending","swarmTasks","swarmRuns","t3Runs","t3Attempts","t3Sessions","t3Requests","t3Turns","t3Workflows","legacyClients"].map(k=>[k,0]));
const external={local:74,tailscale:74,relay:74},internal={ordinary:74,opencodeCatalog:5,jcodeCatalog:1,opencodeUpstream:5,jcodeUpstream:1,aliases:true};
function fixture(){
 const current={Name:"/"+prefix+"-blue",Id:"blue",Image:image,State:{Running:true,Health:{Status:"healthy"}},Mounts:[{Type:"volume",Name:"data",Destination:"/data"}],HostConfig:{NetworkMode:network},NetworkSettings:{Networks:{[network]:{IPAddress:"10.100.2.2",IPAMConfig:null,Aliases:null}}}};
 const old={Name:"/"+prefix+"-green-463bbf94",Id:"old",Image:"old-image",State:{Running:false}};
 const ingress={Name:"/"+prefix,Id:"ingress",Image:"old-ingress",State:{Running:false},NetworkSettings:{Networks:{[network]:{Aliases:aliases}}}};
 const rows=[current,old,ingress],state={phase:"legacy-migrated",new_id:"blue",new_image:image,old_id:"old",old_image:"old-image",ingress_id:"ingress",ingress_image:"old-ingress",volume:"data",external};
 const net={Name:network,Driver:"bridge",IPAM:{Config:[{Subnet:"10.100.2.0/24",Gateway:"10.100.2.1"}]},Containers:{blue:{IPv4Address:"10.100.2.2/24"}}};
 const opt={rows,state,net,relays:{desired:"10.100.2.3",valid:true,ids:["one","two","three"]},activity,connections:0,external,keysAvailable:true};
 return {current,old,ingress,rows,state,opt};
}
test("repair guard requires exact state, free old IP, original aliases, three identical relays and no tasks",()=>{
 const f=fixture();assert.equal(networkRepairPlan(f.opt).ready,true);
 for(const extra of [{activity:{...activity,t3Runs:1}},{connections:1},{relays:{...f.opt.relays,valid:false}},{keysAvailable:false},
  {net:{...f.opt.net,Containers:{occupied:{IPv4Address:"10.100.2.3/24"}}}},{net:{...f.opt.net,IPAM:{Config:[{Subnet:"10.100.3.0/24",Gateway:"10.100.3.1"}]}}}]){
  assert.equal(networkRepairPlan({...f.opt,...extra}).ready,false);
 }
});
function simulated({failed=false,busy=false}={}){
 const f=fixture(),calls=[];let saved=null;
 const r={get:()=>f.current,stop:()=>{calls.push("stop");f.current.State.Running=false;},ensureNone:()=>assert.equal(f.current.State.Running,false),
 disconnectNetwork:()=>{calls.push("disconnect");assert.equal(f.current.State.Running,false);delete f.current.NetworkSettings.Networks[network];},
 connectNetwork:(_n,_id,ip,a)=>{calls.push("connect:"+(ip??"dynamic")+":"+a.join(","));assert.equal(f.current.State.Running,false);f.current.NetworkSettings.Networks[network]={IPAddress:ip??"10.100.2.2",Aliases:a,IPAMConfig:ip?{IPv4Address:ip}:null};},
 start:()=>{calls.push("start");assert.equal(f.current.State.Running,false);f.current.State.Running=true;},
 verify:()=>{calls.push("verify");}};
 const o={plan:networkRepairPlan(f.opt),current:f.current,state:f.state,key:"fixture",writeState:x=>{saved=x;},audit:()=>activity,socketCheck:()=>busy?1:0,verifyExternal:()=>external,
 networkProof:()=>({ip:f.current.NetworkSettings.Networks[network].IPAddress,aliases:f.current.NetworkSettings.Networks[network].Aliases}),
 verifyInternal:()=>failed?{...internal,ordinary:0}:internal};
 return {r,o,f,calls,saved:()=>saved};
}
test("repair stops exact blue, attaches static edge and aliases, restarts same ID and verifies relays",()=>{
 const x=simulated(),st=executeNetworkRepair(x.r,x.o);
 assert.deepEqual(x.calls,["stop","disconnect","connect:10.100.2.3:ccr,claude-code-router","start","verify"]);
 assert.equal(st.new_id,"blue");assert.equal(st.network_repair.ip,"10.100.2.3");assert.equal(x.f.current.State.Running,true);
});
test("failed internal verification restores previous dynamic network on the same blue",()=>{
 const x=simulated({failed:true});assert.throws(()=>executeNetworkRepair(x.r,x.o),/Internal relay verification/);
 assert.equal(x.f.current.NetworkSettings.Networks[network].IPAddress,"10.100.2.2");assert.equal(x.f.current.State.Running,true);
 assert.deepEqual(x.calls.slice(-5),["stop","disconnect","connect:dynamic:","start","verify"]);
});
test("active connection prevents any stop",()=>{
 const x=simulated({busy:true});assert.throws(()=>executeNetworkRepair(x.r,x.o),/Activity changed/);assert.deepEqual(x.calls,[]);
});
