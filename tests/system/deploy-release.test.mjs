import test from "node:test";
import assert from "node:assert/strict";
import { releasePlan, runner, executeApply, executeRollback, requiredOverrides } from "../../scripts/deploy-release.mjs";
const oldImage="sha256:"+"a".repeat(64), newImage="sha256:"+"b".repeat(64), base="1".repeat(40), candidate="2".repeat(40), patch="3".repeat(40), gateway="4".repeat(40);
const secret="synthetic-fake-web-token";
const overrides={CCR_DOCKER_SYNC_PUBLIC_ENDPOINT:"true",CCR_GATEWAY_CORE_PORT:"3457",CCR_NO_GATEWAY:"false",CCR_PUBLIC_BASE_URL:"https://example.test",CCR_WEB_ALLOWED_ORIGINS:"https://example.test",CCR_WEB_AUTH_TOKEN:secret,CCR_WEB_AUTH_TOKEN_QUERY:"false"};
const receipt={base,candidate,patch,gateway,image:newImage,verification:{source_exact_diff:true,built_bundle_contains_fix:true,artifact_wire_regression:"10/10"}};
const images={
  [oldImage]:{Id:oldImage,Config:{Env:["NODE_ENV=production"],Labels:{"org.opencontainers.image.revision":base}}},
  [newImage]:{Id:newImage,Config:{Env:["NODE_ENV=production"],Labels:{"org.opencontainers.image.revision":candidate,"ccr.release.base":base,"ccr.release.patch":patch,"ccr.gateway.revision":gateway}}}
};
function container(slot,image=oldImage,running=true,id=slot){
  return {Name:"/claude-code-router-"+slot,Id:id,Image:image,State:{Running:running,Health:{Status:"healthy"}},
    Config:{Env:["NODE_ENV=production",...Object.entries(overrides).map(([k,v])=>k+"="+v)]},
    Mounts:[{Type:"volume",Name:"ccr-data",Destination:"/data",RW:true}],
    HostConfig:{NetworkMode:"bridge",RestartPolicy:{Name:"unless-stopped"},PortBindings:{"8080/tcp":[{HostIp:"127.0.0.1",HostPort:"3458"}]}}};
}
const old=()=>container("green");
const options=(rows,extra={})=>({rows,images,receipt,slot:"blue",connections:0,verifyKeyAvailable:true,...extra});
test("legacy ingress or second active CCR blocks without mutation",()=>{
  const legacy={...old(),Name:"/claude-code-router-green-463bbf94"};
  const ingress={...old(),Name:"/claude-code-router",Id:"ingress"};
  for(const rows of [[legacy],[legacy,ingress],[old(),container("blue",newImage)]]){
    const p=releasePlan(options(rows));assert.equal(p.ready,false);assert.ok(p.blockers.some(x=>x.includes("Legacy")||x.includes("exactly one")));
  }
});
test("canonical plan verifies immutable image and exact live override names without disclosing values",()=>{
  const p=releasePlan(options([old()]));assert.equal(p.ready,true);
  assert.equal(p.override_names.length,7);assert.ok(!JSON.stringify(p).includes(secret));
  assert.deepEqual(requiredOverrides(old(),images[oldImage]),overrides);
  assert.equal(releasePlan(options([old()],{connections:1})).ready,false);
  assert.equal(releasePlan(options([old()],{verifyKeyAvailable:false})).ready,false);
  assert.equal(releasePlan(options([old()],{slot:"green"})).ready,false);
  assert.equal(releasePlan(options([old(),container("blue",newImage,false)])).ready,false);
  assert.equal(releasePlan(options([old()],{receipt:{...receipt,patch:"5".repeat(40)}})).ready,false);
});
test("canonical file comparison rejects absent, changed, or unknown override variables",()=>{
  const p=releasePlan(options([old()],{envSource:"file",centralEnv:{}}));assert.equal(p.ready,false);assert.ok(p.missing_env.includes("CCR_WEB_AUTH_TOKEN"));
  assert.equal(releasePlan(options([old()],{envSource:"file",centralEnv:overrides})).ready,true);
  const c=old();c.Config.Env.push("UNEXPECTED=hidden");
  const invalid=releasePlan(options([c]));assert.equal(invalid.ready,false);assert.ok(!JSON.stringify(invalid).includes("hidden"));
});
test("Docker launch passes only env variable names in argv; values remain in process env",()=>{
  let captured;
  const r=runner((binary,args,env)=>{
    if(args[0]==="ps")return "";
    if(args[0]==="run"){captured={args,env};return "fake-id\n";}
    throw Error("Unexpected fake command");
  });
  assert.equal(r.launch({source:old(),slot:"blue",image:newImage,overrides,publicPort:false}),"fake-id");
  assert.ok(captured.args.includes("--env"));assert.ok(captured.args.includes("CCR_WEB_AUTH_TOKEN"));
  assert.ok(!captured.args.join(" ").includes(secret));assert.equal(captured.env.CCR_WEB_AUTH_TOKEN,secret);
  assert.ok(!captured.args.includes("--publish"));
});
function fake({failVerify=null,connections=0}={}){
  const first=old(), rows=[first],calls=[];let state, launches=0;
  const get=id=>rows.find(c=>c.Id===id);
  const active=()=>rows.filter(c=>c.State.Running);
  const ensureNone=()=>assert.equal(active().length,0,"never run two CCR applications");
  return {calls,rows,get,active,all:()=>rows,ensureNone,connections:()=>connections,
    launch({source,slot,image,publicPort}){ensureNone();const c=container(slot,image,true,"next-"+(++launches));assert.equal(c.Mounts[0].Name,source.Mounts[0].Name);rows.push(c);calls.push("launch:"+publicPort);return c.Id;},
    stop(id){calls.push("stop:"+id);get(id).State.Running=false;},remove(id){calls.push("remove:"+id);assert.equal(get(id).State.Running,false);rows.splice(rows.indexOf(get(id)),1);},
    start(id){ensureNone();calls.push("start:"+id);get(id).State.Running=true;},
    verify(id,_key,published){calls.push("verify:"+id+":"+published);if(failVerify===id+":"+published)throw new Error("synthetic verification failure");},
    writeState(v){state=v;},state:()=>state};
}
test("one-copy apply verifies candidate without public binding before publishing and preserves stopped old slot/volume",()=>{
  const r=fake(),source=r.rows[0],plan=releasePlan(options(r.rows));
  const result=executeApply(r,{plan,source,slot:"blue",image:newImage,overrides,key:"fixture",writeState:r.writeState});
  assert.equal(result.phase,"live");assert.deepEqual(r.calls,["stop:green","launch:false","verify:next-1:false","stop:next-1","remove:next-1","launch:true","verify:next-2:true"]);
  assert.equal(r.active().length,1);assert.equal(r.active()[0].Image,newImage);assert.equal(r.get("green").State.Running,false);
  assert.equal(r.state().volume,"ccr-data");assert.ok(!JSON.stringify(r.state()).includes(secret));
  const rp=releasePlan(options(r.rows,{slot:"green",action:"rollback",rollbackState:result}));
  assert.equal(rp.ready,true);
  executeRollback(r,{plan:rp,current:r.active()[0],old:r.get("green"),key:"fixture",writeState:r.writeState,state:result});
  assert.equal(r.active()[0].Id,"green");assert.equal(r.state().phase,"rolled-back");
});
test("failure at private or public candidate health restores old exactly; busy connections do not stop",()=>{
  for(const failVerify of ["next-1:false","next-2:true"]){
    const r=fake({failVerify}),source=r.rows[0],plan=releasePlan(options(r.rows));
    assert.throws(()=>executeApply(r,{plan,source,slot:"blue",image:newImage,overrides,key:"fixture",writeState:r.writeState}),/synthetic/);
    assert.deepEqual(r.active().map(c=>c.Id),["green"]);assert.equal(r.rows.length,1);assert.ok(r.calls.includes("verify:green:true"));
  }
  const r=fake({connections:1}),source=r.rows[0];
  assert.throws(()=>executeApply(r,{plan:{ready:true},source,slot:"blue",image:newImage,overrides,key:"fixture",writeState:r.writeState}),/connections/);
  assert.deepEqual(r.calls,[]);
});
test("failed rollback restores current known slot, never runs both",()=>{
  const r=fake({failVerify:"green:true"}),source=r.rows[0],plan=releasePlan(options(r.rows));
  const st=executeApply(r,{plan,source,slot:"blue",image:newImage,overrides,key:"fixture",writeState:r.writeState});
  const rp=releasePlan(options(r.rows,{slot:"green",action:"rollback",rollbackState:st}));
  assert.throws(()=>executeRollback(r,{plan:rp,current:r.active()[0],old:r.get("green"),key:"fixture",writeState:r.writeState,state:st}),/synthetic/);
  assert.equal(r.active().length,1);assert.equal(r.active()[0].Id,st.new_id);
});
