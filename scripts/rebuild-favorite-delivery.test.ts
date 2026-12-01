import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";
import ts from "typescript";
import type {FavoriteIntent} from "../src/rebuild/app/favorites";
import type * as Delivery from "../src/rebuild/app/favoriteDelivery";

const code=ts.transpileModule(readFileSync("src/rebuild/app/favoriteDelivery.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const plain=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
function fixture({diskBlocked=false,mirrorBlocked=false}={}){
 const disk=new Map<string,unknown>(),mirror=new Map<string,string>();let visits=0;
 const tab=()=>{
  const exports={};
  vm.runInNewContext(code,{exports,localStorage:{get length(){return mirror.size;},key:(index:number)=>[...mirror.keys()][index],getItem:(key:string)=>mirror.get(key)||null,setItem:(key:string,value:string)=>{if(mirrorBlocked)throw new Error("Mirror unavailable");mirror.set(key,value);},removeItem:(key:string)=>{if(mirrorBlocked)throw new Error("Mirror unavailable");mirror.delete(key);}},require:()=>({
   localWrite:async(account:string,name:string,value:unknown)=>{if(diskBlocked)throw new Error("Disk unavailable");disk.set("account:"+account+":"+name,plain(value));},
   localEntries:async(account:string,prefix:string)=>{if(diskBlocked)throw new Error("Disk unavailable");return [...disk].filter(([key])=>key.startsWith("account:"+account+":"+prefix)).map(([key,value])=>{visits++;return {name:key.slice(("account:"+account+":").length),value:plain(value)};});},
   offlineDatabase:async()=>{if(diskBlocked)throw new Error("Disk unavailable");return {transaction:()=>({done:Promise.resolve(),store:{get:async(key:string)=>disk.get(key),delete:async(key:string)=>disk.delete(key)}})};},
  })});
  return exports as typeof Delivery;
 };
 return {disk,mirror,tab,get visits(){return visits;}};
}
const intent=(operationId="sent-choice",liked=false):FavoriteIntent=>({operationId,liked,baseRevision:1,createdAt:100,track:{id:"song",title:"Song",artists:["Artist"],artistId:null,albumId:null,albumTitle:null,coverUrl:null,durationMs:180000,versionLabel:"Original",reference:{provider:"deezer",id:"1"},references:[]}});

for(const mode of [{},{diskBlocked:true},{mirrorBlocked:true}])test("dispatched favorites survive reopening with one available storage path "+JSON.stringify(mode),async()=>{
 const f=fixture(mode),original=intent();await f.tab().writeFavoriteDelivery("owner","song",original);
 assert.deepEqual(plain(await f.tab().readFavoriteDeliveries("owner")),{song:original});
 assert.deepEqual(plain(await f.tab().readFavoriteDeliveries("another-owner")),{});
 await f.tab().clearFavoriteDelivery("owner","song",original.operationId);assert.deepEqual(plain(await f.tab().readFavoriteDeliveries("owner")),{});
});

test("a late predecessor cleanup cannot erase a newer dispatched choice",async()=>{
 const f=fixture(),old=intent("older"),latest={...intent("newer",true),createdAt:101};
 await f.tab().writeFavoriteDelivery("owner","song",old);await f.tab().writeFavoriteDelivery("owner","song",latest);
 await f.tab().clearFavoriteDelivery("owner","song",old.operationId);assert.deepEqual(plain(await f.tab().readFavoriteDeliveries("owner")),{song:latest});
});

test("delivery hydration scans only its account marker range and ignores malformed identities",async()=>{
 const f=fixture();for(let i=0;i<1000;i++)f.disk.set("account:other:audio:"+i,{blob:"audio"});
 await f.tab().writeFavoriteDelivery("owner","song",intent());f.disk.set("account:owner:favorite-delivery:wrong",intent());f.disk.set("account:owner:favorite-delivery:bad",{liked:"yes"});
 assert.deepEqual(Object.keys(await f.tab().readFavoriteDeliveries("owner")),["song"]);assert.equal(f.visits,3);
});

test("a dispatch marker rejects total storage failure before an operation can be sent",async()=>{
 const f=fixture({diskBlocked:true,mirrorBlocked:true});await assert.rejects(f.tab().writeFavoriteDelivery("owner","song",intent()));
});
