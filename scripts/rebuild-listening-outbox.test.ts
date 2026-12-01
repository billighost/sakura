import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {test} from "node:test";
import ts from "typescript";
import {listeningTimeFallsInPeriod} from "../src/rebuild/app/listeningEvidence";
import type {ListenChunk} from "../src/rebuild/app/offline";

const compiled=ts.transpileModule(readFileSync("src/rebuild/app/offline.ts","utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const cutoff=Date.UTC(2026,10,8);
const chunk=(id:string,occurredAt="2026-11-07T00:00:00Z"):ListenChunk=>({eventId:id,recordingId:"recording",sequence:0,msPlayed:1000,positionMs:1000,completed:false,context:"home",occurredAt});

function fixture(options:{status?:number;receipt?:Record<string,unknown>;statuses?:Record<string,number>;diskFailure?:boolean;mirrorFailure?:boolean;offline?:boolean;storage?:{disk:Map<string,unknown>;mirror:Map<string,string>}}={}){
 const disk=options.storage?.disk||new Map<string,unknown>(),mirror=options.storage?.mirror||new Map<string,string>(),requests:Array<{chunk:ListenChunk;signal:AbortSignal}>=[],uploads:ListenChunk[][]=[];let holdWrite:Promise<void>|null=null;
 const navigator={onLine:!options.offline};
 const entries={
  async get(_store:string,key:string){return disk.get(key);},
  async put(_store:string,value:unknown,key:string){if(options.diskFailure)throw new Error("Storage unavailable");if(holdWrite&&key.includes(":listen:"))await holdWrite;disk.set(key,value);},
  async delete(_store:string,key:string){disk.delete(key);},
  transaction(){return {done:Promise.resolve(),store:{get(key:string){return entries.get("entries",key);},put(value:unknown,key:string){return entries.put("entries",value,key);},delete(key:string){return entries.delete("entries",key);},async openCursor(range?:{lower:string;upper:string;lowerOpen:boolean}){
   if(options.diskFailure)throw new Error("Storage unavailable");
   const keys=[...disk.keys()].sort().filter(key=>!range||(range.lowerOpen?key>range.lower:key>=range.lower)&&key<=range.upper);
   function cursor(index:number):unknown{const key=keys[index];return key===undefined?null:{key,value:disk.get(key),async delete(){disk.delete(key);},async continue(){return cursor(index+1);}};}
   return cursor(0);
  }}};},
 };
 const exports:Record<string,unknown>={};
 const storage={get length(){return mirror.size;},key:(index:number)=>[...mirror.keys()][index]||null,getItem:(key:string)=>mirror.get(key)||null,setItem:(key:string,value:string)=>{if(options.mirrorFailure)throw new Error("Storage unavailable");mirror.set(key,value);},removeItem:(key:string)=>mirror.delete(key)};
 vm.runInNewContext(compiled,{exports,require:(name:string)=>name==="idb"?{openDB:async()=>entries}:name==="./listeningEvidence"?{listeningTimeFallsInPeriod}:{},navigator,localStorage:storage,IDBKeyRange:{bound:(lower:string,upper:string,lowerOpen:boolean)=>({lower,upper,lowerOpen})},AbortController,DOMException,Blob,crypto:webcrypto,TextEncoder,performance,Date,setTimeout,clearTimeout,fetch:async(_url:string,init:{body:string;signal:AbortSignal})=>{
  const body=JSON.parse(init.body),chunks:ListenChunk[]=body.chunks||[body];uploads.push(chunks);
  requests.push(...chunks.map(chunk=>({chunk,signal:init.signal})));
  const status=body.chunks?(options.status??(options.statuses?200:undefined)):(options.statuses?.[body.eventId]??options.status);
  const reply=(item:ListenChunk)=>{const rejection=options.statuses?.[item.eventId];return rejection&&rejection!==200?{status:rejection}:options.receipt??{accepted:true,eventId:item.eventId,sequence:item.sequence};};
  if(status)return {ok:status>=200&&status<300,status,json:async()=>body.chunks?{receipts:chunks.map(reply)}:reply(body)};
  return new Promise((_resolve,reject)=>init.signal.addEventListener("abort",()=>reject(new DOMException("Canceled","AbortError")),{once:true}));
 }});
 return {disk,mirror,navigator,uploads,pendingMirrorSize:()=>[...mirror.keys()].filter(key=>key.startsWith('sakura-v2-outbox:')).length,pendingDiskSize:()=>[...disk.keys()].filter(key=>key.includes(':listen:')).length,requests,api:exports as unknown as {deliverListen:(accountId:string,chunk:ListenChunk)=>Promise<boolean>;drainListen:(accountId:string,options?:{maxChunks?:number})=>Promise<{accepted:number;more:boolean}>;clearListeningOutbox:(accountId:string,period:"week"|"month"|"all",cutoffMs:number)=>Promise<void>},hold(promise:Promise<void>){holdWrite=promise;}};
}

test("clearing a week cancels its current delivery and retains older and other-account evidence",async()=>{
 const f=fixture(),recent=chunk("recent"),older=chunk("older","2026-10-20T00:00:00Z"),other=chunk("other");
 f.disk.set("account:a:listen:older:0",older);f.mirror.set("sakura-v2-outbox:a:older:0",JSON.stringify(older));f.disk.set("account:b:listen:other:0",other);f.mirror.set("sakura-v2-outbox:b:other:0",JSON.stringify(other));
 const delivery=f.api.deliverListen("a",recent);await tick();assert.equal(f.requests.length,1);await f.api.clearListeningOutbox("a","week",cutoff);assert.equal(await delivery,false);assert.equal(f.requests[0].signal.aborted,true);
 assert.equal(f.disk.has("account:a:listen:recent:0"),false);assert.equal(f.mirror.has("sakura-v2-outbox:a:recent:0"),false);assert.equal(f.disk.has("account:a:listen:older:0"),true);assert.equal(f.mirror.has("sakura-v2-outbox:a:older:0"),true);assert.equal(f.disk.has("account:b:listen:other:0"),true);
});
test("a delayed storage write cannot recreate cleared listening or begin an HTTP upload",async()=>{
 const f=fixture();let release:()=>void=()=>{};f.hold(new Promise<void>(resolve=>{release=resolve;}));const delivery=f.api.deliverListen("a",chunk("delayed"));await tick();const cleared=f.api.clearListeningOutbox("a","all",cutoff);await tick();release();await cleared;assert.equal(await delivery,false);assert.equal(f.requests.length,0);assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);
});


test("a delayed outbox reader cannot submit a chunk erased before delivery began",async()=>{
 const f=fixture();await f.api.clearListeningOutbox("a","week",cutoff);assert.equal(await f.api.deliverListen("a",chunk("stale-read")),false);assert.equal(f.requests.length,0);assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);
});

test("all-time clearing retains a new listen that happened after the deletion receipt",async()=>{
 const f=fixture(),fresh=chunk("fresh","2026-11-09T00:00:00Z");const delivery=f.api.deliverListen("a",fresh);await tick();await f.api.clearListeningOutbox("a","all",cutoff);assert.equal(f.requests[0].signal.aborted,false);assert.equal(f.disk.has("account:a:listen:fresh:0"),true);await f.api.clearListeningOutbox("a","all",cutoff+2*86400000);assert.equal(await delivery,false);
});


test("unreadable or legacy ID-less entries survive without preventing healthy listening from syncing",async()=>{
 const f=fixture({status:200});f.disk.set("account:a:listen::0",chunk(""));f.mirror.set("sakura-v2-outbox:a:broken-json:0","{");f.mirror.set("sakura-v2-outbox:a:good:0",JSON.stringify(chunk("good")));f.disk.set("account:b:listen:broken:0",{eventId:null});await f.api.drainListen("a");assert.equal(f.requests.length,1);assert.equal(f.requests[0].chunk.eventId,"good");assert.equal(f.mirror.get("sakura-v2-outbox:a:broken-json:0"),"{");assert.equal(f.mirror.has("sakura-v2-outbox:a:good:0"),false);assert.equal(f.disk.has("account:a:listen::0"),true);assert.equal(f.disk.has("account:b:listen:broken:0"),true);
});

for(const status of [400,404,409,410])test(`a rejected ${status} listening chunk is retained without blocking healthy delivery`,async()=>{
 const f=fixture({statuses:{first:status,second:200}});for(const id of ["first","second"]){f.disk.set(`account:a:listen:${id}:0`,chunk(id));f.mirror.set(`sakura-v2-outbox:a:${id}:0`,JSON.stringify(chunk(id)));}await f.api.drainListen("a");assert.equal(f.requests.length,2);assert.equal(f.disk.has("account:a:listen:first:0"),true);assert.equal(f.disk.has("account:a:listen:second:0"),false);assert.equal(f.pendingMirrorSize(),1);assert.equal((f.disk.get("account:a:listen-rejection:first:0") as {status:number}).status,status);
});

test("a session error keeps listening pending for the account's next sign-in",async()=>{
 const f=fixture({status:401});f.disk.set("account:a:listen:first:0",chunk("first"));await f.api.drainListen("a");assert.equal(f.requests.length,1);assert.equal(f.disk.has("account:a:listen:first:0"),true);
});

for(const receipt of [{},{accepted:true},{accepted:true,eventId:"another-event",sequence:0},{accepted:true,eventId:"pending",sequence:1},{accepted:false,privateSession:true,retry:true},{accepted:false,discarded:true}])test(`an unacknowledged successful HTTP response keeps exact evidence: ${JSON.stringify(receipt)}`,async()=>{
 const f=fixture({status:200,receipt});assert.equal(await f.api.deliverListen("a",chunk("pending")),false);assert.equal(f.disk.has("account:a:listen:pending:0"),true);assert.equal(f.pendingMirrorSize(),1);
});

test("a paused account retains prior listening until its later accepted retry",async()=>{
 const options={status:200,receipt:{accepted:false,retry:true,privateSession:true} as Record<string,unknown>},f=fixture(options);
 assert.equal(await f.api.deliverListen("a",chunk("before-pause")),false);options.receipt={accepted:true,eventId:"before-pause",sequence:0};await f.api.drainListen("a");assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);assert.equal(f.requests.length,2);assert.deepEqual(f.requests[0].chunk,f.requests[1].chunk);
});

for(const receipt of [{accepted:false,discarded:true,learningPaused:true},{accepted:false,discarded:true,cleared:true}])test("an explicit privacy or erasure receipt retires intentionally removed evidence",async()=>{
 const f=fixture({status:200,receipt:{...receipt,eventId:"removed",sequence:0}});assert.equal(await f.api.deliverListen("a",chunk("removed")),true);assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);
});

test("listening never starts uploading if both durable storage paths fail",async()=>{
 const f=fixture({status:200,diskFailure:true,mirrorFailure:true});await assert.rejects(f.api.deliverListen("a",chunk("unsaved")),/Storage unavailable/);assert.equal(f.requests.length,0);
});

test("temporary loss of both storage paths retries the exact measurement while still offline",async()=>{
 const options={status:200,diskFailure:true,mirrorFailure:true,offline:true},f=fixture(options),item=chunk("blocked");
 await assert.rejects(f.api.deliverListen("a",item),/Storage unavailable/);
 assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);assert.equal(f.requests.length,0);
 options.diskFailure=false;
 assert.equal((await f.api.drainListen("a")).accepted,0);assert.equal(f.pendingDiskSize(),1);assert.equal(f.requests.length,0);
 f.navigator.onLine=true;assert.equal((await f.api.drainListen("a")).accepted,1);assert.deepEqual(f.requests[0].chunk,item);
});

test("recovery sends one stable receipt for two copies of a legacy measurement",async()=>{
 const original={...chunk(""),recordingId:"80000000-0000-4000-8000-000000000091",sequence:3};
 const diskKey="account:a:listen::3",mirrorKey="sakura-v2-outbox:a::3",f=fixture({status:503});
 f.disk.set(diskKey,original);f.mirror.set(mirrorKey,JSON.stringify(original));
 await f.api.drainListen("a");assert.equal(f.requests.length,1);assert.equal(f.disk.has(diskKey),true);assert.equal(f.mirror.has(mirrorKey),true);
 const recovered=f.requests[0].chunk;assert.match(recovered.eventId,/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 assert.equal(recovered.occurredAt,original.occurredAt);assert.equal(recovered.msPlayed,original.msPlayed);assert.equal(recovered.positionMs,original.positionMs);
 const reopened=fixture({status:200,storage:f});await reopened.api.drainListen("a");assert.deepEqual(reopened.requests.map(item=>item.chunk),[recovered]);
 assert.equal(f.disk.has(diskKey),false);assert.equal(f.mirror.has(mirrorKey),false);
});

test("legacy storage copies with distinct evidence are recovered independently",async()=>{
 const disk={...chunk(""),recordingId:"80000000-0000-4000-8000-000000000091"},mirror={...disk,msPlayed:1735,occurredAt:"2026-11-07T00:03:00Z"};
 const f=fixture({status:200});f.disk.set("account:a:listen::0",disk);f.mirror.set("sakura-v2-outbox:a::0",JSON.stringify(mirror));
 assert.equal((await f.api.drainListen("a")).accepted,2);assert.equal(new Set(f.requests.map(item=>item.chunk.eventId)).size,2);
 assert.equal(f.requests.reduce((sum,item)=>sum+item.chunk.msPlayed,0),2735);assert.equal(f.pendingDiskSize(),0);assert.equal(f.pendingMirrorSize(),0);
});

test("a slow gateway reduces the batch size on the next drain without losing entries",async()=>{
 const options={status:503},f=fixture(options);
 for(let i=0;i<64;i++){const value=chunk("event-"+String(i).padStart(2,"0"));f.disk.set(`account:a:listen:${value.eventId}:0`,value);}
 assert.equal((await f.api.drainListen("a")).accepted,0);assert.equal(f.uploads[0].length,32);assert.equal(f.pendingDiskSize(),64);
 options.status=200;assert.equal((await f.api.drainListen("a")).accepted,64);assert.ok(f.uploads.slice(1).every(batch=>batch.length<=16));assert.equal(f.pendingDiskSize(),0);
});

test("changing the caller accumulator cannot alter the queued listening payload",async()=>{
 const f=fixture({status:503}),value=chunk("snapshot"),delivery=f.api.deliverListen("a",value);value.msPlayed=3000;await delivery;assert.equal(f.requests[0].chunk.msPlayed,1000);assert.equal((f.disk.get("account:a:listen:snapshot:0") as ListenChunk).msPlayed,1000);
});

for(const storageFailure of [{},{diskFailure:true},{mirrorFailure:true}])test("a hundred rejected chunks cannot starve healthy evidence after reopening "+JSON.stringify(storageFailure),async()=>{
 const statuses=Object.fromEntries(Array.from({length:100},(_,i)=>["old-"+String(i).padStart(3,"0"),404]));const options={status:200,statuses,...storageFailure},f=fixture(options);
 const rejected=Array.from({length:100},(_,i)=>"old-"+String(i).padStart(3,"0"));
 for(const id of [...rejected,"zz-healthy"]){const value=chunk(id);f.disk.set(`account:a:listen:${id}:0`,value);f.mirror.set(`sakura-v2-outbox:a:${id}:0`,JSON.stringify(value));}
 f.disk.set("account:b:listen:private:0",chunk("private"));
 await f.api.drainListen("a",{maxChunks:100});assert.equal(f.requests.length,100);assert.equal(f.requests.some(request=>request.chunk.eventId==="zz-healthy"),false);
 const reopened=fixture({...options,storage:f});await reopened.api.drainListen("a",{maxChunks:100});
 assert.equal(reopened.requests.some(request=>request.chunk.eventId==="zz-healthy"),true);assert.equal(f.disk.has("account:a:listen:zz-healthy:0"),false);assert.equal(f.mirror.has("sakura-v2-outbox:a:zz-healthy:0"),false);
 for(const id of rejected)assert.equal(f.disk.has(`account:a:listen:${id}:0`),true);assert.equal(f.disk.has("account:b:listen:private:0"),true);assert.equal(reopened.requests.some(request=>request.chunk.eventId==="private"),false);
 statuses[rejected[0]]=200;await reopened.api.drainListen("a");assert.equal(f.disk.has(`account:a:listen:${rejected[0]}:0`),false);
});

for(const failure of [{},{mirrorFailure:true},{diskFailure:true}])test(`a full offline week survives process reopen and drains in batches ${JSON.stringify(failure)}`,async()=>{
 const offline=fixture({status:200,offline:true,...failure});
 const expected=Array.from({length:1400},(_,index)=>({...chunk(`event-${String(Math.floor(index/4)).padStart(4,"0")}`,new Date(cutoff-7*86400000+Math.floor(index/200)*86400000+(index%200)*15000).toISOString()),sequence:index%4}));
 for(const item of expected)await offline.api.deliverListen("a",item);
 assert.equal(offline.uploads.length,0);
 const reopened=fixture({status:200,storage:offline,...failure});
 let total=0;
 for(let page=0;page<8;page++){
  const drain=reopened.api.drainListen("a");assert.equal(drain,reopened.api.drainListen("a"));
  const result=await drain;total+=result.accepted;if(!result.more)break;
 }
 assert.equal(total,expected.length);
 assert.deepEqual(reopened.requests.map(request=>request.chunk),expected);
 assert.equal(reopened.pendingDiskSize(),0);assert.equal(reopened.pendingMirrorSize(),0);
 assert.ok(reopened.uploads.length<50);
});

test("a lost response and a mismatched batch receipt leave the original chunks retryable",async()=>{
 const options:{status:number;offline:boolean;receipt?:Record<string,unknown>}={status:503,offline:true},f=fixture(options);
 const items=[chunk("first"),chunk("second")];for(const item of items)await f.api.deliverListen("a",item);
 f.navigator.onLine=true;assert.equal((await f.api.drainListen("a")).accepted,0);assert.equal(f.pendingDiskSize(),2);
 options.status=200;options.receipt={accepted:true,eventId:"first",sequence:0};assert.equal((await f.api.drainListen("a")).accepted,1);assert.equal(f.pendingDiskSize(),1);
 delete options.receipt;await f.api.drainListen("a");assert.equal(f.pendingDiskSize(),0);
 assert.deepEqual(f.requests.filter(request=>request.chunk.eventId==="second").map(request=>request.chunk),[items[1],items[1],items[1]]);
});

test("a persisted drain position remains account scoped when another account reconnects",async()=>{
 const f=fixture({status:200,statuses:{blocked:404}});f.disk.set("account:a:listen:blocked:0",chunk("blocked"));await f.api.drainListen("a");
 f.disk.set("account:b:listen:aaa:0",chunk("aaa"));f.disk.set("account:b:listen:zzz:0",chunk("zzz"));const reopened=fixture({status:200,storage:f});await reopened.api.drainListen("b");
 assert.equal(reopened.requests.length,2);assert.deepEqual(reopened.requests.map(request=>request.chunk.eventId),["aaa","zzz"]);assert.equal(f.disk.has("account:a:listen:blocked:0"),true);
});
