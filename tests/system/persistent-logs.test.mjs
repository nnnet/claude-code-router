import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {rotate,archiveRotation} from "../../docker/persistent-logs.mjs";
const root=path.resolve(".tmp/persistent-logs-test-"+process.pid);
test("size bound, retained generations, failed reopen preserves file, no symlink follow",()=>{
 fs.mkdirSync(root,{recursive:true});
 try {
  const f=path.join(root,"stream.log");
  fs.writeFileSync(f,"123");assert.equal(rotate(f,{max:4}),false);
  fs.writeFileSync(f,"1234");assert.equal(rotate(f,{max:4,reopen:()=>false}),false);assert.equal(fs.readFileSync(f,"utf8"),"1234");
  for(let i=0;i<8;i++){fs.writeFileSync(f,String(i).repeat(4));assert.equal(rotate(f,{max:4,keep:5}),true);}
  const names=fs.readdirSync(root);assert.equal(names.length,5);assert.equal(names.filter(n=>n.includes(".rotated-")).length,5);
  fs.symlinkSync(names[0],f);assert.throws(()=>rotate(f,{max:1}),/regular log/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test("evicted generation archived before removal and retained under separate ceiling",()=>{
 const d=root+"-archives";fs.mkdirSync(d,{recursive:true});
 try{const source=path.join(d,"source");const archive=path.join(d,"archive");fs.mkdirSync(source);fs.mkdirSync(archive);const f=path.join(source,"stream.log");
 for(let i=0;i<3;i++){fs.writeFileSync(f,"fixture"+i);assert.equal(rotate(f,{max:1,keep:1,archiveOld:p=>archiveRotation(p,archive)}),true);}
 assert.equal(fs.readdirSync(source).length,1);assert.equal(fs.readdirSync(archive).length,2);
 fs.writeFileSync(f,"fixture-fail");rotate(f,{max:1,keep:0,archiveOld:()=>false});assert.ok(fs.readdirSync(source).length>=1);
 }finally{fs.rmSync(d,{recursive:true,force:true});}
});
