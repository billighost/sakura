import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {webcrypto} from "node:crypto";
import {MessageChannel} from "node:worker_threads";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const accountId="90000000-0000-4000-8000-000000000001",recordingId="80000000-0000-4000-8000-000000000001",assetId="81000000-0000-4000-8000-000000000001",token="82000000-0000-4000-8000-000000000001";
const source=readFileSync(new URL("../public/sw.js",import.meta.url),"utf8");
async function hash(bytes:Uint8Array){return Buffer.from(await webcrypto.subtle.digest("SHA-256",bytes)).toString("hex");}
async function fixture(options:{ready?:boolean;manager?:boolean;managerStatus?:string;hidden?:boolean;audioStart?:number;legacy?:boolean}={}){
 const bytes=Uint8Array.from({length:590001},(_,index)=>(index*17+index%29)%256),sha256=await hash(bytes),entries=new Map<string,unknown>(),network:Array<{start:number;end:number}>=[],joined:number[]=[];
 const prefix=`account:${accountId}:`,fingerprint={assetId,sizeBytes:bytes.length,sha256};
 const bridge={accountId,recordingId,...fingerprint,fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=${assetId}`,mimeType:"audio/mpeg",...options.legacy||options.audioStart===undefined?{}:{nativeOpening:true}};
 const openingEnd=options.audioStart?Math.min(bytes.length,Math.ceil((options.audioStart+32768)/262144)*262144):0;
 const record={version:1,recordingId,track:{id:recordingId},chunkBytes:262144,mimeType:"audio/mpeg",fingerprint,...options.audioStart?{audioStartBytes:options.audioStart,audioOpeningEndBytes:openingEnd}:{}};
 entries.set(prefix+"download:"+recordingId,record);
 async function save(offset:number){const data=bytes.slice(offset,offset+262144);entries.set(prefix+"chunk:"+recordingId+":"+offset,{offset,blob:new Blob([data],{type:"audio/mpeg"}),sha256:await hash(data)});}
 async function saveOpening(offset:number){const data=bytes.slice(offset,Math.min(offset+32768,openingEnd));entries.set(prefix+"chunk-opening:"+recordingId+":"+offset,{offset,blob:new Blob([data],{type:"audio/mpeg"}),sha256:await hash(data)});}
 await save(0);
 if(options.ready)entries.set(prefix+"audio:"+recordingId,{track:{id:recordingId},blob:new Blob([bytes],{type:"audio/mpeg"}),sizeBytes:bytes.length,sha256});
  const client={visibilityState:options.hidden?"hidden":"visible",postMessage(data:{type:string;offset:number;opening?:boolean},ports:MessagePort[]){if(data.type!=="sakura-audio-chunk")return;void(async()=>{if(options.manager){joined.push(data.offset);if(options.audioStart&&data.opening&&data.offset>=options.audioStart&&data.offset<openingEnd&&(data.offset-options.audioStart)%32768===0)await saveOpening(data.offset);else await save(Math.floor(data.offset/262144)*262144);ports[0].postMessage({status:"ready"});}else ports[0].postMessage({status:options.managerStatus||"unavailable"});ports[0].close();})();}};
 const handlers=new Map<string,(event:unknown)=>void>();
 const context=vm.createContext({self:{location:{origin:"https://sakura.example"},clients:{get:async()=>client},addEventListener(name:string,handler:(event:unknown)=>void){handlers.set(name,handler);},skipWaiting(){},},indexedDB:{},crypto:webcrypto,Blob,Uint8Array,Response,Request,Headers,ReadableStream,AbortController,DOMException,MessageChannel,setTimeout,clearTimeout,URL,
  async fetch(_url:URL,init:RequestInit){const range=/^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get("Range")||"")!;const start=Number(range[1]),end=Number(range[2]);network.push({start,end});return new Response(bytes.slice(start,end+1),{status:206,headers:{"Content-Type":"audio/mpeg","Content-Range":`bytes ${start}-${end}/${bytes.length}`}});},
 });
 vm.runInContext(source,context);
 context.readFixtureEntry=async(key:string)=>entries.get(key);
 context.readFixtureAudioEntries=async(capability:{accountId:string;recordingId:string},offset:number)=>{const prefix=`account:${capability.accountId}:`;return {ready:entries.get(prefix+"audio:"+capability.recordingId),record:entries.get(prefix+"download:"+capability.recordingId),chunk:entries.get(prefix+"chunk:"+capability.recordingId+":"+offset),covering:entries.get(prefix+"chunk:"+capability.recordingId+":"+Math.floor(offset/262144)*262144),opening:entries.get(prefix+"chunk-opening:"+capability.recordingId+":"+offset)};};
 context.saveFixtureCapability=async(key:string,capability:Record<string,unknown>)=>{const {streams,...saved}=capability;void streams;entries.set("audio-bridge:"+key,saved);};
 vm.runInContext("audioEntry=readFixtureEntry;localAudioEntries=readFixtureAudioEntries;saveAudioCapability=saveFixtureCapability",context);
 const api=vm.runInContext("({parseAudioRange,validAudioBridge,audioFingerprintMatches,verifiedAudioChunk,serveDeviceAudio,revokeAudioCapability,audioCapabilities})",context);
 api.audioCapabilities.set(token,{...bridge,clientId:"owner-tab",expiresAt:Date.now()+60000});
 return {...api,context,handlers,bytes,entries,network,joined,bridge,prefix,save,async serve(range?:string,clientId="owner-tab",signal?:AbortSignal,method="GET"){return api.serveDeviceAudio(new Request(`https://sakura.example/_sakura/audio/${token}`,{method,headers:range?{Range:range}:{},signal}),clientId,token) as Promise<Response>;}};
}

test("progressive audio serves persisted prefix and fetches only missing aligned intervals",async()=>{
 const f=await fixture(),response=await f.serve("bytes=120-580000");
 assert.equal(response.status,206);assert.equal(response.headers.get("Content-Range"),`bytes 120-580000/${f.bytes.length}`);assert.equal(response.headers.get("Cache-Control"),"private, no-store");
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(120,580001));
 assert.deepEqual(f.network,[{start:262144,end:524287},{start:524288,end:590000}]);
});

test("progressive playback joins manager chunk flights rather than creating duplicate fetches",async()=>{
 const f=await fixture({manager:true}),response=await f.serve();
 assert.equal(response.status,200);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes);assert.deepEqual(f.joined,[262144,524288]);assert.deepEqual(f.network,[]);
});

test("a hidden client's saved prefix and exact remote bytes play without messaging the page",async()=>{
 const f=await fixture({manager:true,hidden:true}),response=await f.serve("bytes=200000-300000");
 assert.equal(response.status,206);
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(200000,300001));
 assert.deepEqual(f.joined,[]);
 assert.deepEqual(f.network,[{start:262144,end:524287}]);
});

test("a validated MP3 view streams four sparse audio fragments before its enclosing artwork chunk",async()=>{
 const audioStart=334168,f=await fixture({manager:true,audioStart}),response=await f.serve("bytes=0-131071");
 assert.equal(response.status,206);assert.equal(response.headers.get("Content-Range"),`bytes 0-131071/${f.bytes.length-audioStart}`);
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(audioStart,audioStart+131072));
 assert.deepEqual(f.joined,[audioStart,audioStart+32768,audioStart+65536,audioStart+98304]);assert.deepEqual(f.network,[]);
 assert.equal(f.entries.has(f.prefix+"chunk:"+recordingId+":262144"),false);assert.equal((f.entries.get(f.prefix+"download:"+recordingId) as {fingerprint:{sha256:string}}).fingerprint.sha256,f.bridge.sha256);
});

test("virtual MP3 seek and suffix ranges retain original physical byte offsets",async()=>{
 const audioStart=159628,f=await fixture({manager:true,audioStart});let response=await f.serve("bytes=100000-160000");
 assert.equal(response.headers.get("Content-Range"),`bytes 100000-160000/${f.bytes.length-audioStart}`);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(audioStart+100000,audioStart+160001));
 response=await f.serve("bytes=-301");assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(-301));
});

for(const [audioStart,lastOffset,lastSize]of [[159628,257932,4212],[334168,498008,26280],[75074,238914,23230]])test(`the ${audioStart}-byte MP3 view preserves bytes across its ${lastSize}-byte sparse tail`,async()=>{
 const f=await fixture({manager:true,audioStart});f.entries.delete(f.prefix+"chunk:"+recordingId+":0");const openingEnd=lastOffset+lastSize,start=lastOffset-audioStart,end=openingEnd-audioStart+64,response=await f.serve(`bytes=${start}-${end}`);
 assert.equal(response.status,206);assert.equal(response.headers.get("Content-Range"),`bytes ${start}-${end}/${f.bytes.length-audioStart}`);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(lastOffset,openingEnd+65));assert.equal((f.entries.get(f.prefix+"chunk-opening:"+recordingId+":"+lastOffset) as {blob:Blob}).blob.size,lastSize);assert.deepEqual(f.joined,[lastOffset,openingEnd]);assert.deepEqual(f.network,[]);
});

test("a new worker keeps an older page's audio capability in the original byte representation",async()=>{
 const f=await fixture({manager:true,audioStart:334168,legacy:true}),response=await f.serve("bytes=0-999");assert.equal(response.headers.get("Content-Range"),`bytes 0-999/${f.bytes.length}`);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(0,1000));assert.deepEqual(f.joined,[]);assert.deepEqual(f.network,[]);
});

test("a worker restart preserves the MP3 view after full publication removes its partial manifest",async()=>{
 const audioStart=75074,f=await fixture({manager:true,audioStart});let response=await f.serve("bytes=0-99");assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(audioStart,audioStart+100));
 f.entries.set(f.prefix+"audio:"+recordingId,{track:{id:recordingId},blob:new Blob([f.bytes],{type:"audio/mpeg"}),sizeBytes:f.bytes.length,sha256:f.bridge.sha256});f.entries.delete(f.prefix+"download:"+recordingId);f.audioCapabilities.clear();
 response=await f.serve("bytes=0-99");assert.equal(response.headers.get("Content-Range"),`bytes 0-99/${f.bytes.length-audioStart}`);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(audioStart,audioStart+100));assert.deepEqual(f.network,[]);
});

test("audio HEAD reports range metadata without loading or downloading a chunk",async()=>{
 const f=await fixture({manager:true}),response=await f.serve("bytes=262144-262999","owner-tab",undefined,"HEAD");assert.equal(response.status,206);assert.equal(response.headers.get("Content-Range"),`bytes 262144-262999/${f.bytes.length}`);assert.equal(response.headers.get("Content-Type"),"audio/mpeg");assert.deepEqual(f.joined,[]);assert.deepEqual(f.network,[]);
});

test("a transient page chunk failure falls back to the exact gateway without ending playback",async()=>{
 const f=await fixture({managerStatus:"failed"}),response=await f.serve("bytes=262144-262999");
 assert.equal(response.status,206);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(262144,263000));assert.deepEqual(f.network,[{start:262144,end:524287}]);
});

test("an integrity chunk failure never falls through to unverified gateway bytes",async()=>{
 const f=await fixture({managerStatus:"invalid"}),response=await f.serve("bytes=262144-262999");
 assert.equal(response.status,503);assert.deepEqual(f.network,[]);
});

test("client capabilities cannot expose another tab or expired account source",async()=>{
 const f=await fixture();assert.equal((await f.serve("bytes=0-20","another-tab")).status,404);
 f.audioCapabilities.get(token).expiresAt=Date.now()-1;assert.equal((await f.serve()).status,404);assert.deepEqual(f.network,[]);
});

test("saved full audio can serve a suffix offline after partial manifest deletion",async()=>{
 const f=await fixture({ready:true});f.entries.delete(f.prefix+"download:"+recordingId);f.entries.delete(f.prefix+"chunk:"+recordingId+":0");
 const response=await f.serve("bytes=-301");assert.equal(response.status,206);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(-301));assert.deepEqual(f.network,[]);
});

test("corrupt chunks and changed asset fingerprints are never used for playback",async()=>{
 const f=await fixture();const key=f.prefix+"chunk:"+recordingId+":0",chunk=f.entries.get(key) as {blob:Blob};chunk.blob=new Blob([new Uint8Array(262144)]);
 let response=await f.serve("bytes=0-99");assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(0,100));assert.equal(f.network.length,1);
 await f.save(0);const record=f.entries.get(f.prefix+"download:"+recordingId) as {fingerprint:{assetId:string}};record.fingerprint.assetId="81000000-0000-4000-8000-000000000099";
 response=await f.serve("bytes=0-99");assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(0,100));assert.equal(f.network.length,2);
});

test("invalid ranges are rejected and bridges accept only the canonical same-origin gateway",async()=>{
 const f=await fixture();for(const range of ["bytes=9999999999-","bytes=20-10","bytes=0-1,3-4","bytes=-0","items=0-20"]){const response=await f.serve(range);assert.equal(response.status,416);assert.equal(response.headers.get("Content-Range"),`bytes */${f.bytes.length}`);}
 assert.equal(f.validAudioBridge(f.bridge),true);assert.equal(f.validAudioBridge({...f.bridge,fallbackUrl:"https://other.example/audio"}),false);assert.equal(f.validAudioBridge({...f.bridge,fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=wrong`}),false);assert.deepEqual(f.network,[]);
});

test("request cancellation stops progressive preparation without dropping saved chunks",async()=>{
 const f=await fixture(),controller=new AbortController();controller.abort();const response=await f.serve("bytes=0-99","owner-tab",controller.signal);assert.equal(response.status,499);assert.ok(f.entries.has(f.prefix+"chunk:"+recordingId+":0"));assert.deepEqual(f.network,[]);
});

test("revoking an account aborts its already-open audio streams",async()=>{
 const f=await fixture(),response=await f.serve();f.revokeAudioCapability(token);await assert.rejects(response.arrayBuffer(),/expired|Abort/i);assert.equal((await f.serve()).status,404);
});

test("incorrect upstream byte intervals are refused before they reach the player",async()=>{
 const f=await fixture();f.context.fetch=async()=>new Response(new Uint8Array(262144),{status:206,headers:{"Content-Type":"audio/mpeg","Content-Range":`bytes 0-262143/${f.bytes.length}`}});
 const response=await f.serve("bytes=262144-262999");assert.equal(response.status,503);
});

test("a worker restart restores only the same client's unexpired persisted capability",async()=>{
 const f=await fixture();f.entries.set("audio-bridge:"+token,{...f.bridge,clientId:"owner-tab",expiresAt:Date.now()+60000});f.audioCapabilities.clear();
 assert.equal((await f.serve("bytes=0-99","another-tab")).status,404);
 const response=await f.serve("bytes=0-99");assert.equal(response.status,206);assert.deepEqual(new Uint8Array(await response.arrayBuffer()),f.bytes.slice(0,100));assert.deepEqual(f.network,[]);
});

test("an in-flight worker registration cannot restore a capability after account revocation",async()=>{
 const f=await fixture();f.audioCapabilities.clear();let startSave:()=>void=()=>{},releaseSave:()=>void=()=>{};
 const started=new Promise<void>(resolve=>{startSave=resolve;}),deferred=new Promise<void>(resolve=>{releaseSave=resolve;});
 f.context.saveFixtureCapability=async(key:string,capability:Record<string,unknown>)=>{startSave();await deferred;f.entries.set("audio-bridge:"+key,capability);};
 f.context.deleteFixtureCapability=async(key:string)=>{f.entries.delete("audio-bridge:"+key);};
 f.context.pruneFixtureCapabilities=async(clientId?:string)=>{for(const [key,value]of f.entries)if(key.startsWith("audio-bridge:")&&(value as {clientId:string}).clientId===clientId)f.entries.delete(key);};
 vm.runInContext("saveAudioCapability=saveFixtureCapability;deleteAudioCapability=deleteFixtureCapability;pruneAudioCapabilities=pruneFixtureCapabilities",f.context);
 const work:Promise<unknown>[]=[],replies:string[]=[],message=f.handlers.get("message")!;
 message({origin:"https://sakura.example",source:{id:"owner-tab"},data:{type:"sakura-audio-register",token,bridge:f.bridge},ports:[{postMessage(data:{status:string}){replies.push(data.status);},close(){}}],waitUntil(promise:Promise<unknown>){work.push(promise);}});
 await started;
 message({origin:"https://sakura.example",source:{id:"owner-tab"},data:{type:"sakura-audio-revoke"},ports:[],waitUntil(promise:Promise<unknown>){work.push(promise);}});
 releaseSave();await Promise.all(work);assert.deepEqual(replies,["unavailable"]);assert.equal(f.audioCapabilities.has(token),false);assert.equal(f.entries.has("audio-bridge:"+token),false);assert.equal((await f.serve("bytes=0-99")).status,404);
});

test("a late helper registration acknowledgement cannot recreate a revoked account lease",async()=>{
 const pending:Array<{data:{type:string};port:MessagePort}>=[],exports:Record<string,unknown>={};
 const controller={postMessage(data:{type:string},ports?:MessagePort[]){if(data.type==="sakura-audio-register")pending.push({data,port:ports![0]});}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker:{controller,addEventListener(){}}},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown)=>Promise<string|undefined>,revoke=exports.revokePartialPlayback as ()=>void;
 const input={track:{id:recordingId},assetId,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=${assetId}`};
 const old=partial(accountId,input);assert.equal(pending.length,1);revoke();pending[0].port.postMessage({status:"ready",version:1});pending[0].port.close();assert.equal(await old,undefined);
 const fresh=partial(accountId,input);assert.equal(pending.length,2,"A fresh request must register again rather than reuse the revoked lease");pending[1].port.postMessage({status:"ready",version:1});pending[1].port.close();assert.match((await fresh)!,/^\/_sakura\/audio\//);revoke();
});

test("one progressive lease can be revoked without interrupting another active source",async()=>{
 const pending:Array<{data:{type:string;token:string};port:MessagePort}>=[],revoked:string[]=[],exports:Record<string,unknown>={};
 const controller={postMessage(data:{type:string;token:string},ports?:MessagePort[]){if(data.type==="sakura-audio-register")pending.push({data,port:ports![0]});else if(data.type==="sakura-audio-revoke-token")revoked.push(data.token);}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker:{controller,addEventListener(){}}},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown)=>Promise<string|undefined>,revokeUrl=exports.revokePartialPlaybackUrl as (url:string)=>void,revokeAll=exports.revokePartialPlayback as ()=>void;
 const secondRecording="80000000-0000-4000-8000-000000000002",secondAsset="81000000-0000-4000-8000-000000000002",make=(recording:string,asset:string)=>({track:{id:recording},assetId:asset,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recording}/audio?assetId=${asset}`});
 const first=partial(accountId,make(recordingId,assetId)),second=partial(accountId,make(secondRecording,secondAsset));for(const registration of pending){registration.port.postMessage({status:"ready",version:1});registration.port.close();}const firstUrl=(await first)!,secondUrl=(await second)!;revokeUrl(firstUrl);assert.deepEqual(revoked,[firstUrl.split("/").at(-1)]);assert.notEqual(secondUrl,firstUrl);revokeUrl(secondUrl);assert.deepEqual(revoked,[firstUrl.split("/").at(-1),secondUrl.split("/").at(-1)]);revokeAll();
});

test("same-song media consumers receive independently releasable capabilities",async()=>{
 const pending:Array<{data:{type:string;token:string};port:MessagePort}>=[],revoked:string[]=[],exports:Record<string,unknown>={};
 const controller={postMessage(data:{type:string;token:string},ports?:MessagePort[]){if(data.type==="sakura-audio-register")pending.push({data,port:ports![0]});else if(data.type==="sakura-audio-revoke-token")revoked.push(data.token);}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker:{controller,addEventListener(){}}},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown)=>Promise<string|undefined>,release=exports.revokePartialPlaybackUrl as (url:string)=>void,revokeAll=exports.revokePartialPlayback as ()=>void;
 const input={track:{id:recordingId},assetId,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=${assetId}`};
 const first=partial(accountId,input),second=partial(accountId,input);assert.equal(pending.length,2);for(const registration of pending){registration.port.postMessage({status:"ready",version:1});registration.port.close();}
 const firstUrl=(await first)!,secondUrl=(await second)!;assert.notEqual(firstUrl,secondUrl);
 release(firstUrl);assert.deepEqual(revoked,[firstUrl.split("/").at(-1)]);release(secondUrl);assert.deepEqual(revoked,[firstUrl.split("/").at(-1),secondUrl.split("/").at(-1)]);revokeAll();
});

test("expired capabilities are revoked and live capacity is never silently evicted",async()=>{
 let now=1000;const pending:Array<{data:{type:string;token:string};port:MessagePort}>=[],revoked:string[]=[],exports:Record<string,unknown>={};
 const controller={postMessage(data:{type:string;token:string},ports?:MessagePort[]){if(data.type==="sakura-audio-register")pending.push({data,port:ports![0]});else if(data.type==="sakura-audio-revoke-token")revoked.push(data.token);}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker:{controller,addEventListener(){}}},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController,Date:{now:()=>now}});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown)=>Promise<string|undefined>,release=exports.revokePartialPlaybackUrl as (url:string)=>void,revokeAll=exports.revokePartialPlayback as ()=>void;
 const make=(index:number)=>{const recording=`80000000-0000-4000-8000-${String(index).padStart(12,"0")}`,asset=`81000000-0000-4000-8000-${String(index).padStart(12,"0")}`;return {track:{id:recording},assetId:asset,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recording}/audio?assetId=${asset}`};};
 const first=partial(accountId,make(1));pending[0].port.postMessage({status:"ready",version:1});pending[0].port.close();const firstUrl=(await first)!;now+=5*60*60*1000+1;
 const replacement=partial(accountId,make(2));assert.deepEqual(revoked,[firstUrl.split("/").at(-1)]);pending[1].port.postMessage({status:"ready",version:1});pending[1].port.close();const urls=[(await replacement)!];
 for(let index=3;index<=65;index++){const request=partial(accountId,make(index)),registration=pending.at(-1)!;registration.port.postMessage({status:"ready",version:1});registration.port.close();urls.push((await request)!);}
 assert.equal(urls.length,64);assert.equal(await partial(accountId,make(66)),undefined);assert.equal(pending.length,65);assert.equal(revoked.length,1);
 release(urls[0]);const admitted=partial(accountId,make(66));assert.equal(pending.length,66);pending.at(-1)!.port.postMessage({status:"ready",version:1});pending.at(-1)!.port.close();assert.match((await admitted)!,/^\/_sakura\/audio\//);revokeAll();
});

test("the page bridge distinguishes transient manager failures from recording-integrity failures",async()=>{
 const pending:Array<{data:{type:string;token:string};port:MessagePort}>=[],listeners=new Map<string,(event:{data:{type:string;token:string;requestId:string;offset:number};ports:Array<{postMessage:(value:{status:string})=>void;close:()=>void}>})=>void>(),exports:Record<string,unknown>={};
 const controller={postMessage(data:{type:string;token:string},ports?:MessagePort[]){if(data.type==="sakura-audio-register")pending.push({data,port:ports![0]});}};
 const serviceWorker={controller,addEventListener(name:string,listener:(event:{data:{type:string;token:string;requestId:string;offset:number};ports:Array<{postMessage:(value:{status:string})=>void;close:()=>void}>})=>void){listeners.set(name,listener);}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
  const partial=exports.partialPlaybackUrl as (id:string,source:unknown,ensure:(offset:number,signal:AbortSignal)=>Promise<unknown>)=>Promise<string|undefined>,revoke=exports.revokePartialPlayback as ()=>void;
 const input={track:{id:recordingId},assetId,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=${assetId}`};
  const cases=[{error:undefined,status:"unavailable"},{error:new Error("Temporary network failure"),status:"unavailable"},{error:Object.assign(new Error("Fingerprint mismatch"),{name:"DownloadIntegrityError"}),status:"invalid"}];
  for(const [index,item] of cases.entries()){
   const registration=partial(accountId,input,async()=>{if(item.error)throw item.error;return undefined;});pending[index].port.postMessage({status:"ready",version:1});pending[index].port.close();const address=await registration,registeredToken=address!.split("/").at(-1)!;
   const replies:string[]=[];listeners.get("message")!({data:{type:"sakura-audio-chunk",token:registeredToken,requestId:"range-"+index,offset:0},ports:[{postMessage(value){replies.push(value.status);},close(){}}]});
   await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(replies,[item.status]);
   revoke();
  }
});

test("deep background audit: a range requested just before lock falls back without waiting for the page",async()=>{
 const listeners=new Map<string,EventListener>(),exports:Record<string,unknown>={};
 const document=Object.assign(new EventTarget(),{visibilityState:"visible"});
 const controller={postMessage(_data:unknown,ports?:MessagePort[]){if(ports){ports[0].postMessage({status:"ready",version:1});ports[0].close();}}};
 const serviceWorker={controller,addEventListener(name:string,listener:EventListener){listeners.set(name,listener);}};
 const context=vm.createContext({exports,module:{exports},document,navigator:{serviceWorker},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown,ensure:(offset:number,signal:AbortSignal)=>Promise<unknown>)=>Promise<string|undefined>;
 let requestSignal:AbortSignal|undefined,finish!:(value:unknown)=>void;
 const address=await partial(accountId,{track:{id:recordingId},assetId,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:`/api/v2/recordings/${recordingId}/audio?assetId=${assetId}`},(_offset,signal)=>{requestSignal=signal;return new Promise(resolve=>{finish=resolve;});});
 const registeredToken=address!.split("/").at(-1)!;
 const replies:string[]=[];
 const message=(requestId:string)=>listeners.get("message")!({data:{type:"sakura-audio-chunk",token:registeredToken,requestId,offset:0},ports:[{postMessage(value:{status:string}){replies.push(value.status);},close(){}}]} as unknown as Event);
 message("before-lock");await Promise.resolve();
 document.visibilityState="hidden";document.dispatchEvent(new Event("visibilitychange"));
 assert.equal(requestSignal!.aborted,true);assert.deepEqual(replies,["unavailable"]);
 finish({});await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(replies,["unavailable"]);
 document.visibilityState="visible";document.dispatchEvent(new Event("visibilitychange"));message("after-unlock");await Promise.resolve();
 assert.equal(requestSignal!.aborted,false);finish({});await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(replies,["unavailable","ready"]);
});

test("deep background audit: a worker that retires while registering playback leaves the direct stream available",async()=>{
 const exports:Record<string,unknown>={};
 const channels:MessageChannel[]=[];
 class Channel extends MessageChannel {constructor(){super();channels.push(this);}}
 const controller={postMessage(){throw new DOMException("Worker is not active","InvalidStateError");}};
 const serviceWorker={controller,addEventListener(){}};
 const context=vm.createContext({exports,module:{exports},navigator:{serviceWorker},location:{origin:"https://sakura.example"},crypto:webcrypto,MessageChannel:Channel,setTimeout,clearTimeout,URL,AbortController});
 const js=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/partialPlayback.ts",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;vm.runInContext(js,context);
 const partial=exports.partialPlaybackUrl as (id:string,source:unknown)=>Promise<string|undefined>;
 try{
  assert.equal(await partial(accountId,{track:{id:recordingId},assetId,sizeBytes:10,sha256:"a".repeat(64),url:"/source",fallbackUrl:"/api/v2/recordings/"+recordingId+"/audio?assetId="+assetId}),undefined);
 }finally{for(const channel of channels){channel.port1.close();channel.port2.close();}}
});
