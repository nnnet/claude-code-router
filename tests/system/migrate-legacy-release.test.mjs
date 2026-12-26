import test from "node:test";
import assert from "node:assert/strict";
import {migrationPlan,executeMigration,migrationChecks,legacyRollbackPlan,executeLegacyRollback} from "../../scripts/migrate-legacy-release.mjs";
const prefix="claude-code-router";
const base="463bbf94a1cd8aea02e289dc5b32bc534b1a2328",fix="a91db9ab3b47d410d4ddd2ba99d19d9985aaa57a";
const candidate="sha256:2ac4c3a7fe0df938062fab87bc04c730704b8ac914610c1b5929e2017c59d11d";
const oldImage="sha256:"+"a".repeat(64),legacyImage="sha256:"+"b".repeat(64),revision="c60be7451c86b1de7621fd643622b6aeef9276ad",gateway="0a2c0abd48d2144ed0ac2ce4d954a661c51ffcb1";
const env={CCR_DOCKER_SYNC_PUBLIC_ENDPOINT:"true",CCR_GATEWAY_CORE_PORT:"3457",CCR_NO_GATEWAY:"false",CCR_PUBLIC_BASE_URL:"https://example.test",CCR_WEB_ALLOWED_ORIGINS:"https://example.test",CCR_WEB_AUTH_TOKEN:"secret-fixture-not-a-real-key",CCR_WEB_AUTH_TOKEN_QUERY:"false"};
const receipt={base,patch:fix,image:candidate,candidate:revision,gateway,verification:{artifact_wire_regression:"10/10",source_exact_diff:true,built_bundle_contains_fix:true}};
const images={[oldImage]:{Id:oldImage,Config:{Env:[],Labels:{"org.opencontainers.image.revision":base}}},[legacyImage]:{Id:legacyImage,Config:{Env:[]}},[candidate]:{Id:candidate,Config:{Env:[],Labels:{"ccr.release.base":base,"ccr.release.patch":fix,"org.opencontainers.image.revision":revision,"ccr.gateway.revision":gateway}}}};
const noWork=Object.fromEntries(["requestPending","appSockets","admissionPending","rawPending","swarmTasks","swarmRuns","t3Runs","t3Attempts","t3Sessions","t3Requests","t3Turns","t3Workflows","legacyClients"].map(k=>[k,0]));
const external={local:74,tailscale:74,relay:74};
function c(suffix,id,image,port){
 return {Name:"/"+prefix+suffix,Id:id,Image:image,State:{Running:true,Health:{Status:"healthy"}},Config:{Env:Object.entries(env).map(([k,v])=>k+"="+v)},Mounts:[{Type:"volume",Name:"data-"+id,Destination:"/data",RW:true}],HostConfig:{NetworkMode:"network",PortBindings:{"8080/tcp":[{HostIp:port===3458?"":"127.0.0.1",HostPort:String(port)}]},RestartPolicy:{Name:"unless-stopped"}}};
}
function fixture(){
 const old=c("-green-463bbf94","green",oldImage,32769),ingress=c("","ingress",legacyImage,3458);
 const stale=[c("-green-bd60603d","old1",legacyImage,32770),c("-green-20261218-105637","old2",legacyImage,32768)];
 const rows=[old,ingress,...stale];
 const opt={rows,images,receipt,slot:"blue",activity:noWork,connections:0,ingressEvidence:{valid:true,target:prefix+"-green-463bbf94:8080",sha256:"f".repeat(64)},externalEvidence:external,verifyKeyAvailable:true};
 return {old,ingress,stale,rows,opt};
}
test("exact migration proof allows only audited legacy layout, image, ingress and zero work",()=>{
 const f=fixture(),p=migrationPlan(f.opt);assert.equal(p.ready,true);assert.ok(!JSON.stringify(p).includes(env.CCR_WEB_AUTH_TOKEN));
 for(const extra of [{activity:{...noWork,t3Runs:1}},{activity:{...noWork,swarmTasks:1}},{activity:{}},{connections:1},{receipt:{...receipt,image:oldImage}},
 {ingressEvidence:{valid:true,target:"different:8080",sha256:"x"}},{externalEvidence:{...external,relay:73}},{rows:[...f.rows,c("-red","unexpected",legacyImage,1234)]}]){
   assert.equal(migrationPlan({...f.opt,...extra}).ready,false);
 }
});
function fake({failVerify="",failExternal=false,audits=[noWork,noWork,noWork],busy=0}={}){
 const f=fixture(),calls=[],active=()=>f.rows.filter(x=>x.State.Running);let launches=0,reads=0,ext=0,saved=null;
 const get=id=>f.rows.find(c=>c.Id===id);
 const r={calls,all:()=>f.rows,get,active,ensureNone:()=>assert.equal(active().length,0,"candidate cannot overlap legacy"),
  stop(id){calls.push("stop:"+id);get(id).State.Running=false;},remove(id){calls.push("remove:"+id);assert.equal(get(id).State.Running,false);f.rows.splice(f.rows.indexOf(get(id)),1);},
  startLegacy(id,allowed){assert.ok(active().every(c=>allowed.includes(c.Id)));calls.push("restore:"+id);get(id).State.Running=true;},
  launch({source,slot,image,publicPort,operationId}){r.ensureNone();assert.equal(source.Mounts[0].Name,"data-green");assert.equal(source.HostConfig.PortBindings["8080/tcp"][0].HostPort,"3458");const x=c("-"+slot,"new"+(++launches),image,3458);x.Mounts=structuredClone(source.Mounts);x.Config.Labels={"ccr.release.operation":operationId};f.rows.push(x);calls.push("launch:"+publicPort);return x.Id;},
  verify(id,_key,published){calls.push("verify:"+id+":"+published);if(failVerify===id+":"+published)throw Error("synthetic health/GET failure");}};
 const o={plan:migrationPlan(f.opt),old:f.old,ingress:f.ingress,stale:f.stale,overrides:env,key:"fixture",writeState:x=>{saved=x;},audit:()=>audits[reads++]??noWork,
  verifyExternal:()=>{calls.push("external");ext++;return failExternal&&ext===1?{...external,relay:0}:external;},socketCheck:()=>busy};
 return {r,o,f,calls,saved:()=>saved,active};
}
test("success closes ingress, drains, stops exact old applications, verifies privately then direct stable endpoint",()=>{
 const x=fake();const state=executeMigration(x.r,x.o);
 assert.deepEqual(x.calls,["stop:ingress","stop:old1","stop:old2","stop:green","launch:false","verify:new1:false","stop:new1","remove:new1","launch:true","verify:new2:true","external"]);
 assert.equal(x.active().length,1);assert.equal(state.phase,"legacy-migrated");assert.equal(state.volume,"data-green");assert.ok(!JSON.stringify(state).includes(env.CCR_WEB_AUTH_TOKEN));
});
test("request or unfinished task before stop changes nothing",()=>{
 for(const x of [fake({busy:1}),fake({audits:[{...noWork,swarmTasks:1}]})]){
  assert.throws(()=>executeMigration(x.r,x.o),/Activity changed/);assert.deepEqual(x.calls,[]);assert.equal(x.active().length,4);
 }
});
test("task after ingress closes restores ingress, leaves serving green and stale slots untouched",()=>{
 const x=fake({audits:[noWork,{...noWork,t3Runs:1}]});
 assert.throws(()=>executeMigration(x.r,x.o),/Task or request/);
 assert.deepEqual(x.calls,["stop:ingress","restore:ingress","verify:green:true","external"]);
 assert.equal(x.active().length,4);
});
test("private/public health or GET failure and public relay failure restores exact original green+ingress",()=>{
 for(const x of [fake({failVerify:"new1:false"}),fake({failVerify:"new2:true"}),fake({failExternal:true})]){
  assert.throws(()=>executeMigration(x.r,x.o),/synthetic|catalogue changed/);
  assert.deepEqual(x.active().map(c=>c.Id).sort(),["green","ingress"]);
  assert.ok(x.calls.indexOf("restore:green")<x.calls.indexOf("restore:ingress"));
  assert.ok(x.calls.includes("verify:green:true"));assert.equal(x.saved(),null);
 }
});
test("stable idle connections are not pending, legacy or data-queued sockets block, closed ingress requires zero",()=>{
 const checks=migrationChecks((cmd)=>{assert.equal(cmd,"ss");return "0 0 127.0.0.1:3458 127.0.0.1:50000\n0 0 127.0.0.1:50000 127.0.0.1:3458\n";},"/tmp/fake-ccr");
 assert.equal(checks.connections(false).blocking,0);assert.equal(checks.connections(true).blocking,2);
 const busy=migrationChecks(()=>"0 2 127.0.0.1:3458 127.0.0.1:50000\n0 0 127.0.0.1:32769 127.0.0.1:50001\n","/tmp/fake-ccr");
 assert.equal(busy.connections(false).blocking,2);
});

test("explicit legacy rollback plan requires exact stopped ingress hash and restores original pair",()=>{
 const x=fake();const state=executeMigration(x.r,x.o);
 const opt={rows:x.f.rows,state,activity:noWork,connections:0,externalEvidence:external,ingressEvidence:{sha256:state.ingress_sha256},verifyKeyAvailable:true,slot:"green"};
 assert.equal(legacyRollbackPlan({...opt,ingressEvidence:{sha256:"changed"}}).ready,false);
 const plan=legacyRollbackPlan(opt);assert.equal(plan.ready,true);
 executeLegacyRollback(x.r,{plan,current:x.active()[0],old:x.f.old,ingress:x.f.ingress,state,key:"fixture",audit:()=>noWork,socketCheck:()=>0,verifyExternal:()=>external,writeState:()=>{}});
 assert.deepEqual(x.active().map(c=>c.Id).sort(),["green","ingress"]);
});
test("failed explicit rollback stops legacy pair and restores sole candidate",()=>{
 const x=fake();const state=executeMigration(x.r,x.o);
 const current=x.active()[0],opt={rows:x.f.rows,state,activity:noWork,connections:0,externalEvidence:external,ingressEvidence:{sha256:state.ingress_sha256},verifyKeyAvailable:true,slot:"green"};
 const plan=legacyRollbackPlan(opt);assert.equal(plan.ready,true);
 const verify=x.r.verify;x.r.verify=(id,key,pub)=>{if(id==="green")throw Error("synthetic rollback GET");return verify(id,key,pub);};
 x.r.start=id=>{x.r.ensureNone();x.r.get(id).State.Running=true;};
 assert.throws(()=>executeLegacyRollback(x.r,{plan,current,old:x.f.old,ingress:x.f.ingress,state,key:"fixture",audit:()=>noWork,socketCheck:()=>0,verifyExternal:()=>external,writeState:()=>{}}),/synthetic rollback GET/);
 assert.equal(x.active().length,1);assert.equal(x.active()[0].Id,current.Id);
});

test("guarded legacy rollback moves static IP only while stopped and restores it on failed verification",()=>{
 for(const failure of [false,true]){
  const x=fake();const state=executeMigration(x.r,x.o),current=x.active()[0];
  const edge={network:"net",ip:"10.100.2.3",aliases:["ccr","claude-code-router"]};
  state.network_repair=edge;
  current.NetworkSettings={Networks:{net:{IPAddress:edge.ip,Aliases:edge.aliases,IPAMConfig:{IPv4Address:edge.ip}}}};
  x.f.ingress.NetworkSettings={Networks:{net:{IPAddress:"",Aliases:edge.aliases}}};
  x.r.disconnectNetwork=(net,id)=>{assert.equal(x.r.get(id).State.Running,false);delete x.r.get(id).NetworkSettings.Networks[net];};
  x.r.connectNetwork=(net,id,ip,aliases)=>{assert.equal(x.r.get(id).State.Running,false);if(ip)assert.ok(x.f.rows.every(c=>c.NetworkSettings?.Networks?.[net]?.IPAddress!==ip));x.r.get(id).NetworkSettings.Networks[net]={IPAddress:ip??"",Aliases:aliases};};
  x.r.start=id=>{x.r.ensureNone();x.r.get(id).State.Running=true;};
  const plan=legacyRollbackPlan({rows:x.f.rows,state,activity:noWork,connections:0,externalEvidence:external,ingressEvidence:{sha256:state.ingress_sha256},verifyKeyAvailable:true,slot:"green"});
  assert.equal(plan.ready,true);
  const oldVerify=x.r.verify;x.r.verify=(id,...args)=>{if(failure&&id==="green")throw Error("synthetic rollback GET");return oldVerify(id,...args);};
  const run=()=>executeLegacyRollback(x.r,{plan,current,old:x.f.old,ingress:x.f.ingress,state,key:"fixture",audit:()=>noWork,socketCheck:()=>0,verifyExternal:()=>external,writeState:()=>{},networkProof:id=>({ip:x.r.get(id).NetworkSettings.Networks.net.IPAddress,aliases:edge.aliases}),verifyInternal:()=>({ordinary:74,opencodeCatalog:6,jcodeCatalog:1,opencodeUpstream:74,jcodeUpstream:74,aliases:true})});
  if(failure){assert.throws(run,/synthetic rollback GET/);assert.equal(current.NetworkSettings.Networks.net.IPAddress,edge.ip);assert.equal(x.active().length,1);}
  else{run();assert.equal(x.f.ingress.NetworkSettings.Networks.net.IPAddress,edge.ip);assert.equal(current.NetworkSettings.Networks.net,undefined);}
 }
});
