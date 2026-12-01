"use client";
import { openDB } from "idb";
import type { MusicTrack, Account } from "./types";
import {listeningTimeFallsInPeriod} from "./listeningEvidence";
let database:ReturnType<typeof openDB>|null=null;
const db=()=>database||(database=openDB("sakura-ink-v1",1,{upgrade(db){db.createObjectStore("entries");}}).catch(error=>{database=null;throw error;}));
/** Shared database for atomic download chunk and manifest transactions. */
export const offlineDatabase=db;
const key=(accountId:string,name:string)=>"account:"+accountId+":"+name;
export async function localRead<T>(accountId:string,name:string):Promise<T|undefined>{return (await db()).get("entries",key(accountId,name));}
export async function localWrite(accountId:string,name:string,value:unknown){await (await db()).put("entries",value,key(accountId,name));}
/** Serialize version checks with writes so an older tab cannot commit last. */
export async function localWriteOrdered(accountId:string,name:string,value:Record<string,unknown>,field="savedAt"){
 const tx=(await db()).transaction("entries","readwrite"),nameKey=key(accountId,name),previous=await tx.store.get(nameKey) as Record<string,unknown>|undefined;
 const version=Number(value[field])||0,oldVersion=Number(previous?.[field])||0;
 if(!previous||version>oldVersion||version===oldVersion&&(Number(value.savedAt)||0)>=(Number(previous.savedAt)||0))await tx.store.put(value,nameKey);
 await tx.done;
}
export async function localDelete(accountId:string,name:string){await (await db()).delete("entries",key(accountId,name));}
/** Read a bounded account namespace without scanning other accounts or audio. */
export async function localEntries<T>(accountId:string,prefix:string):Promise<Array<{name:string;value:T}>>{
 const start=key(accountId,prefix),result:Array<{name:string;value:T}>=[];
 let cursor=await (await db()).transaction("entries").store.openCursor(IDBKeyRange.bound(start,start+"\uffff"));
 while(cursor){result.push({name:String(cursor.key).slice(key(accountId,"").length),value:cursor.value as T});cursor=await cursor.continue();}
 return result;
}
export interface OfflineAudio {track:MusicTrack;blob:Blob;sha256:string;sizeBytes:number;savedAt:number;requested?:boolean}
export interface OfflineAudioMetadata {version:1;track:MusicTrack;sha256:string;sizeBytes:number;savedAt:number;requested?:boolean}
export const offlineAudioMetadata=(audio:OfflineAudio):OfflineAudioMetadata=>({version:1,track:audio.track,sha256:audio.sha256,sizeBytes:audio.sizeBytes,savedAt:audio.savedAt,requested:audio.requested});
const audioMetadataCaches=new Map<string,{generation:number;value?:OfflineAudioMetadata[];until:number;flight?:Promise<OfflineAudioMetadata[]>}>();
export function invalidateSavedAudioMetadata(accountId:string){const cached=audioMetadataCaches.get(accountId);if(cached){cached.generation++;cached.value=undefined;cached.until=0;}}
function validAudioMetadata(value:unknown):value is OfflineAudioMetadata {const saved=value as Partial<OfflineAudioMetadata>|undefined;return saved?.version===1&&typeof saved.track?.id==="string"&&!!saved.track.id&&Number.isSafeInteger(saved.sizeBytes)&&saved.sizeBytes!>0&&saved.sizeBytes!<=120*1024*1024&&typeof saved.sha256==="string"&&/^[a-f0-9]{64}$/i.test(saved.sha256)&&Number.isFinite(saved.savedAt);}
/** Legacy files are indexed once; ordinary queue planning never deserializes audio Blobs. */
export async function savedAudioMetadata(accountId:string):Promise<OfflineAudioMetadata[]>{
 let cached=audioMetadataCaches.get(accountId);if(!cached){cached={generation:0,until:0};audioMetadataCaches.set(accountId,cached);if(audioMetadataCaches.size>4){for(const [id,value]of audioMetadataCaches)if(id!==accountId&&!value.flight){audioMetadataCaches.delete(id);break;}}}
 if(cached.value&&cached.until>Date.now())return cached.value;if(cached.flight)return cached.flight;
 const owner=cached;
 const flight=(async()=>{while(true){const generation=owner.generation,database=await db(),audioPrefix=key(accountId,"audio:"),metaPrefix=key(accountId,"audio-meta:");
  const [audioKeys,metadata]=await Promise.all([database.getAllKeys("entries",IDBKeyRange.bound(audioPrefix,audioPrefix+"\uffff")),database.getAll("entries",IDBKeyRange.bound(metaPrefix,metaPrefix+"\uffff"))]);
  const ids=audioKeys.map(String).map(name=>name.slice(audioPrefix.length)),rows=new Map<string,OfflineAudioMetadata>();for(const value of metadata)if(validAudioMetadata(value))rows.set(value.track.id,value);
  const missing=ids.filter(id=>!rows.has(id));
  if(missing.length){for(let start=0;start<missing.length;start+=16){const tx=database.transaction("entries","readwrite");for(const id of missing.slice(start,start+16)){const current=await tx.store.get(audioPrefix+id);if(validOfflineAudio(current)&&current.track.id===id){const value=offlineAudioMetadata(current);await tx.store.put(value,metaPrefix+id);rows.set(id,value);}}await tx.done;}}
  if(generation!==owner.generation)continue;
  const value=ids.flatMap(id=>{const item=rows.get(id);return item?[item]:[];});owner.value=value;owner.until=Date.now()+15000;return value;
 }})();owner.flight=flight;try{return await flight;}finally{if(owner.flight===flight)owner.flight=undefined;}
}
export function validOfflineAudio(value:unknown):value is OfflineAudio {
 const saved=value as Partial<OfflineAudio>|null;
 return !!saved&&saved.blob instanceof Blob&&saved.blob.type.startsWith("audio/")&&typeof saved.sizeBytes==="number"&&Number.isSafeInteger(saved.sizeBytes)&&saved.sizeBytes>0&&saved.sizeBytes<=120*1024*1024&&saved.blob.size===saved.sizeBytes&&typeof saved.sha256==="string"&&/^[a-f0-9]{64}$/i.test(saved.sha256)&&typeof saved.track?.id==="string"&&!!saved.track.id;
}
export async function savedAudio(accountId:string):Promise<OfflineAudio[]>{const result:OfflineAudio[]=[];const prefix=key(accountId,"audio:");let cursor=await (await db()).transaction("entries").store.openCursor(IDBKeyRange.bound(prefix,prefix+"\uffff"));while(cursor){if(validOfflineAudio(cursor.value)&&String(cursor.key)===key(accountId,"audio:"+cursor.value.track.id))result.push(cursor.value);cursor=await cursor.continue();}return result;}
/** Pending listening remains durable across cache cleanup. */
export async function removeAccountCache(accountId:string,options:{includeDownloads?:boolean}={}){
 const database=await db(),tx=database.transaction("entries","readwrite"),prefix=key(accountId,"");
 let cursor=await tx.store.openCursor(IDBKeyRange.bound(prefix,prefix+"\uffff"));
 while(cursor){
  const name=String(cursor.key).slice(prefix.length);
  const audio=["audio:","audio-meta:","download:","chunk:","chunk-opening:"].some(prefix=>name.startsWith(prefix));
  if(!name.startsWith("listen:")&&(options.includeDownloads||!audio))await cursor.delete();
  cursor=await cursor.continue();
 }
 await tx.done;
 invalidateSavedAudioMetadata(accountId);
 const active=await database.get("entries","last-account") as Account|undefined;
 if(active?.id===accountId)await forgetActiveAccount();
}
export async function forgetActiveAccount(){try{localStorage.removeItem("sakura-v2-active-account");localStorage.removeItem("sakura-v2-theme");}catch{}await (await db()).delete("entries","last-account");}
export async function rememberAccount(account:Account){try{localStorage.setItem("sakura-v2-active-account",account.id);}catch{}await (await db()).put("entries",account,"last-account");}
export async function lastAccount():Promise<Account|undefined>{return (await db()).get("entries","last-account");}
export async function verifiedAudio(response:Response,expectedBytes:number,signal:AbortSignal,onProgress:(bytes:number)=>void,expectedSha?:string,idleTimeoutMs=20000):Promise<{blob:Blob;sha256:string}>{
 signal.throwIfAborted();
 if(!response.ok||!response.body)throw new Error("The audio download did not start.");
 const mime=response.headers.get("Content-Type")?.split(";")[0]||"";if(!mime.startsWith("audio/"))throw new Error("The source didn’t return an audio file.");
 if(!Number.isSafeInteger(expectedBytes)||expectedBytes<=0||expectedBytes>120*1024*1024)throw new Error("This audio file cannot be saved on this device.");
 const reader=response.body.getReader();const parts:Uint8Array<ArrayBuffer>[]=[];let bytes=0;let lastPaint=0;
 async function read(){signal.throwIfAborted();let timer:ReturnType<typeof setTimeout>|undefined;let abort:()=>void=()=>{};try{return await Promise.race([reader.read(),new Promise<never>((_,reject)=>{abort=()=>{reject(signal.reason??new DOMException("Canceled","AbortError"));void reader.cancel().catch(()=>{});};signal.addEventListener("abort",abort,{once:true});if(signal.aborted){abort();return;}timer=setTimeout(()=>{reject(new Error("The connection paused before the song finished. Try downloading again."));void reader.cancel().catch(()=>{});},idleTimeoutMs);})]);}finally{if(timer)clearTimeout(timer);signal.removeEventListener("abort",abort);}}
 try{while(true){signal.throwIfAborted();const chunk=await read();signal.throwIfAborted();if(chunk.done)break;bytes+=chunk.value.length;if(bytes>expectedBytes)throw new Error("The audio file size changed. Please try again.");parts.push(new Uint8Array(chunk.value));if(performance.now()-lastPaint>150){onProgress(bytes);lastPaint=performance.now();}}}catch(error){void reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
 if(bytes!==expectedBytes)throw new Error("The connection ended before the complete song arrived.");
 const blob=new Blob(parts,{type:mime});const digest=await crypto.subtle.digest("SHA-256",await blob.arrayBuffer());const sha256=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");if(signal.aborted)throw new DOMException("Canceled","AbortError");if(expectedSha&&sha256!==expectedSha.toLowerCase())throw new Error("The audio file did not match this verified recording. Try again.");onProgress(bytes);return {blob,sha256};
}
export interface ListenChunk {eventId:string;recordingId:string;sequence:number;msPlayed:number;positionMs:number;completed:boolean;skipped?:boolean;context:string;contextId?:string|null;finished?:boolean;occurredAt?:string}
const listenFlights=new Map<string,Promise<boolean>>();
const listenWrites=new Map<string,{chunk:ListenChunk;done:Promise<boolean>}>();
const unstoredListens=new Map<string,Map<string,ListenChunk>>();
const listenRequests=new Map<AbortController,{accountId:string;chunks:ListenChunk[]}>();
const listenClearRanges=new Map<string,{period:"week"|"month"|"all";cutoffMs:number}[]>();
const listenDrainPositions=new Map<string,string>();
const listenScanPositions=new Map<string,string>();
const listenDrains=new Map<string,Promise<{accepted:number;more:boolean}>>();
const listenBatchSizes=new Map<string,number>();
const listenIdentity=(chunk:ListenChunk)=>chunk.eventId+":"+chunk.sequence;
const outboxPrefix=(accountId:string)=>"sakura-v2-outbox:"+accountId+":";
const listenCleared=(accountId:string,chunk:ListenChunk)=>(listenClearRanges.get(accountId)||[]).some(({period,cutoffMs})=>listeningTimeFallsInPeriod(chunk.occurredAt,period,cutoffMs));
const listenOnline=()=>typeof navigator==="undefined"||navigator.onLine!==false;
function validListenChunk(value:unknown):value is ListenChunk {
 const chunk=value as Partial<ListenChunk>|null;
 return !!chunk&&typeof chunk.eventId==="string"&&!!chunk.eventId&&typeof chunk.recordingId==="string"&&!!chunk.recordingId&&Number.isSafeInteger(chunk.sequence)&&chunk.sequence!>=0&&chunk.sequence!<=100000&&Number.isSafeInteger(chunk.msPlayed)&&chunk.msPlayed!>=0&&chunk.msPlayed!<=120000&&Number.isSafeInteger(chunk.positionMs)&&chunk.positionMs!>=0&&chunk.positionMs!<=21600000&&typeof chunk.completed==="boolean"&&(chunk.skipped===undefined||typeof chunk.skipped==="boolean")&&(chunk.finished===undefined||typeof chunk.finished==="boolean")&&typeof chunk.context==="string"&&!!chunk.context.trim()&&chunk.context.length<=40&&(chunk.contextId==null||typeof chunk.contextId==="string"&&!!chunk.contextId.trim()&&chunk.contextId.length<=120)&&(chunk.occurredAt===undefined||typeof chunk.occurredAt==="string"&&Number.isFinite(Date.parse(chunk.occurredAt)));
}
function legacyListen(value:unknown):ListenChunk|undefined {
 const chunk=value as ListenChunk|undefined;
 if(chunk?.eventId===""&&chunk.occurredAt&&/^[a-f0-9-]{36}$/i.test(chunk.recordingId)&&validListenChunk({...chunk,eventId:"recovery"}))return chunk;
}
function legacyPayload(chunk:ListenChunk){
 return JSON.stringify([chunk.recordingId,chunk.sequence,chunk.msPlayed,chunk.positionMs,chunk.completed,chunk.skipped??false,chunk.finished??(chunk.completed||!!chunk.skipped),chunk.context,chunk.contextId??null,chunk.occurredAt]);
}
async function recoveredListen(chunk:ListenChunk):Promise<ListenChunk>{
 // The original play ID is unavailable. Give each surviving measurement a
 // stable identity so tabs, both storage copies and lost receipts can replay it.
 const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("sakura-listening-recovery-v1:"+legacyPayload(chunk))));
 digest[6]=(digest[6]&15)|128;digest[8]=(digest[8]&63)|128;
 const hex=Array.from(digest.slice(0,16),byte=>byte.toString(16).padStart(2,"0")).join("");
 return {...chunk,sequence:0,eventId:`${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`};
}
function sameLegacy(value:unknown,original:ListenChunk){const chunk=legacyListen(value);return !!chunk&&legacyPayload(chunk)===legacyPayload(original);}
/** Clear only listening evidence; saved audio and collection choices stay on this device. */
export async function clearListeningOutbox(accountId:string,period:"week"|"month"|"all"="all",cutoffMs=Date.now()) {
 listenClearRanges.set(accountId,[...(listenClearRanges.get(accountId)||[]),{period,cutoffMs}]);
 const prefix=outboxPrefix(accountId);
 const inPeriod=(chunk:ListenChunk)=>listeningTimeFallsInPeriod(chunk.occurredAt,period,cutoffMs);
 const memory=unstoredListens.get(accountId);
 if(memory){for(const [id,chunk] of memory)if(inPeriod(chunk))memory.delete(id);if(!memory.size)unstoredListens.delete(accountId);}
 for(const [controller,request]of listenRequests)if(request.accountId===accountId&&request.chunks.some(chunk=>listeningTimeFallsInPeriod(chunk.occurredAt,period,cutoffMs)))controller.abort();
 await Promise.allSettled([...listenWrites].filter(([name,write])=>name.startsWith(prefix)&&inPeriod(write.chunk)).map(([,write])=>write.done));
 try{
 const tx=(await db()).transaction("entries","readwrite"),listenPrefix=key(accountId,"listen:");
 let cursor=await tx.store.openCursor(IDBKeyRange.bound(listenPrefix,listenPrefix+"\uffff"));
 while(cursor){
  const chunk=cursor.value as ListenChunk;
  if(listeningTimeFallsInPeriod(chunk?.occurredAt,period,cutoffMs)){
   await Promise.all([cursor.delete(),tx.store.delete(key(accountId,"listen-rejection:"+String(cursor.key).slice(listenPrefix.length)))]);
  }
  cursor=await cursor.continue();
 }
 await tx.done;
 }finally{
  try{const names:string[]=[];for(let i=0;i<localStorage.length;i++){const name=localStorage.key(i);if(name?.startsWith(prefix))names.push(name);}for(const name of names){let chunk:ListenChunk|undefined;try{chunk=JSON.parse(localStorage.getItem(name)||"null");}catch{}if(listeningTimeFallsInPeriod(chunk?.occurredAt,period,cutoffMs))localStorage.removeItem(name);}}catch{}
 }
}

async function acknowledgeListens(accountId:string,results:Array<{chunk:ListenChunk;retired?:boolean;status?:number}>,legacy?:Map<string,ListenChunk>){
 if(!results.length)return;
 try{
  const tx=(await db()).transaction("entries","readwrite"),writes:Promise<unknown>[]=[];
  for(const {chunk,retired,status} of results){
   const id=listenIdentity(chunk),rejection=key(accountId,"listen-rejection:"+id);
   if(retired){writes.push(tx.store.delete(key(accountId,"listen:"+id)),tx.store.delete(rejection));}
   else if(status!==undefined&&!listenCleared(accountId,chunk))writes.push(tx.store.put({status,lastAttemptAt:Date.now()},rejection));
  }
  for(const {chunk,retired} of results){
   const original=retired&&legacy?.get(listenIdentity(chunk));if(!original)continue;
   const name=key(accountId,"listen:"+listenIdentity(original));
   if(sameLegacy(await tx.store.get(name),original))writes.push(tx.store.delete(name),tx.store.delete(key(accountId,"listen-rejection:"+listenIdentity(original))));
  }
  await Promise.all([...writes,tx.done]);
 }catch{/* An unreadable journal can replay committed entries safely. */}
 for(const {chunk,retired} of results)if(retired)try{
  localStorage.removeItem(outboxPrefix(accountId)+listenIdentity(chunk));
  const original=legacy?.get(listenIdentity(chunk));
  if(original){const name=outboxPrefix(accountId)+listenIdentity(original);if(sameLegacy(JSON.parse(localStorage.getItem(name)||"null"),original))localStorage.removeItem(name);}
 }catch{}
}

async function sendListens(accountId:string,chunks:ListenChunk[],timeoutMs:number,legacy?:Map<string,ListenChunk>){
 const retry={accepted:0,retired:0,proceed:false,smaller:false};
 if(!listenOnline())return retry;
 chunks=chunks.filter(chunk=>!listenCleared(accountId,chunk));
 if(!chunks.length)return {...retry,proceed:true};
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs),single=chunks.length===1;
 listenRequests.set(controller,{accountId,chunks});
 try{
  const response=await fetch("/api/v2/history",{method:"POST",headers:{"Content-Type":"application/json","X-Sakura-Account":accountId},body:JSON.stringify(single?chunks[0]:{chunks}),keepalive:single,signal:controller.signal});
  const rejected=(status:unknown):status is number=>status===400||status===404||status===409||status===410;
  if(!response.ok){
   if(!single||!rejected(response.status))return {...retry,smaller:!single&&[502,503,504].includes(response.status)};
   await acknowledgeListens(accountId,[{chunk:chunks[0],status:response.status}],legacy);
   return {...retry,proceed:true};
  }
  const body=await response.json(),receipts:unknown=single?[body]:body?.receipts;
  if(controller.signal.aborted||!Array.isArray(receipts)||receipts.length!==chunks.length)return retry;
  let accepted=0,retired=0,proceed=true;
  const results=chunks.flatMap((chunk,index)=>{
   const receipt=receipts[index];
   const matches=receipt?.eventId===chunk.eventId&&receipt?.sequence===chunk.sequence;
   const saved=matches&&receipt.accepted===true;
   if(saved||matches&&receipt.accepted===false&&receipt.discarded===true){if(saved)accepted++;retired++;return [{chunk,retired:true}];}
   if(rejected(receipt?.status))return [{chunk,retired:false,status:receipt.status}];
   proceed=false;
   return [];
  });
  await acknowledgeListens(accountId,results,legacy);
  return {accepted,retired,proceed,smaller:false};
 }catch{return {...retry,smaller:!single&&controller.signal.aborted&&listenOnline()&&!chunks.some(chunk=>listenCleared(accountId,chunk))};}
 finally{clearTimeout(timer);listenRequests.delete(controller);}
}

export function queueListen(accountId:string,input:ListenChunk):Promise<boolean>{
 const chunk={...input};
 const name="listen:"+listenIdentity(chunk),mirror=outboxPrefix(accountId)+listenIdentity(chunk);
 if(listenCleared(accountId,chunk))return Promise.resolve(false);
 const pending=listenWrites.get(mirror);if(pending)return pending.done;
 const id=listenIdentity(chunk),memory=unstoredListens.get(accountId)||new Map<string,ListenChunk>();
 memory.set(id,chunk);unstoredListens.set(accountId,memory);
 let mirrored=false;try{localStorage.setItem(mirror,JSON.stringify(chunk));mirrored=true;}catch{}
 const done=(async()=>{
  try{
   const tx=(await db()).transaction("entries","readwrite",{durability:"strict"});
   await Promise.all([tx.store.put(chunk,key(accountId,name)),tx.done]);
  }catch(error){if(!mirrored)throw error;}
  memory.delete(id);if(!memory.size&&unstoredListens.get(accountId)===memory)unstoredListens.delete(accountId);
  return !listenCleared(accountId,chunk);
 })().finally(()=>listenWrites.delete(mirror));
 listenWrites.set(mirror,{chunk,done});return done;
}

export async function deliverListen(accountId:string,input:ListenChunk,timeoutMs=10000):Promise<boolean>{
 const chunk={...input},mirror=outboxPrefix(accountId)+listenIdentity(chunk);
 const pending=listenFlights.get(mirror);if(pending)return pending;
 const flight=(async()=>await queueListen(accountId,chunk)&&(await sendListens(accountId,[chunk],timeoutMs)).retired===1)();
 listenFlights.set(mirror,flight);
 try{return await flight;}finally{listenFlights.delete(mirror);}
}
type ListenDrainOptions={timeoutMs?:number;maxDurationMs?:number;maxChunks?:number};
export function drainListen(accountId:string,options:ListenDrainOptions={}){
 const current=listenDrains.get(accountId);if(current)return current;
 const flight=drainListeningJournal(accountId,options).finally(()=>{listenDrains.delete(accountId);});
 listenDrains.set(accountId,flight);
 return flight;
}

async function drainListeningJournal(accountId:string,options:ListenDrainOptions){
 const unstored=unstoredListens.get(accountId);
 if(unstored?.size)await Promise.allSettled([...unstored.values()].map(chunk=>queueListen(accountId,chunk)));
 if(!listenOnline())return {accepted:0,more:false};
 const deadline=performance.now()+(options.maxDurationMs??10000);
 const maxChunks=options.maxChunks??256;
 const pending=new Map<string,ListenChunk>(),legacy=new Map<string,ListenChunk>(),recovery=new Map<string,ListenChunk>();
 function read(value:unknown){
  if(validListenChunk(value)){const id=listenIdentity(value);if(!pending.has(id))pending.set(id,value);return;}
  const old=legacyListen(value);if(old)recovery.set(legacyPayload(old),old);
 }
 const prefix=key(accountId,"listen:"),upper=prefix+"\uffff",mirrorPrefix=outboxPrefix(accountId);
 let scannedAll=true;
 try{
  const database=await db(),limit=Math.max(32,maxChunks);
  const position=listenScanPositions.get(accountId)||await localRead<unknown>(accountId,"listen-scan-progress").catch(()=>undefined);
  const lower=typeof position==="string"&&position.startsWith(prefix)&&position<upper?position:prefix;
  let last:string|undefined,scanned=0;
  for(const [left,right] of lower===prefix?[[prefix,upper]]:[[lower,upper],[prefix,lower]]){
   let cursor=await database.transaction("entries").store.openCursor(IDBKeyRange.bound(left,right,left===lower&&left!==prefix));
   while(cursor&&scanned<limit&&performance.now()<deadline){
    const name=String(cursor.key),chunk=cursor.value;
    last=name;scanned++;
    read(chunk);
    cursor=await cursor.continue();
   }
   if(cursor||scanned>=limit||performance.now()>=deadline){scannedAll=false;break;}
  }
  if(last){listenScanPositions.set(accountId,last);await localWrite(accountId,"listen-scan-progress",last).catch(()=>{});}
 }catch{}
 // Keep unreadable entries available for recovery without letting them block valid plays.
 try{
  for(let i=0;i<localStorage.length;i++){
   const name=localStorage.key(i);if(!name?.startsWith(mirrorPrefix))continue;
   try{
    read(JSON.parse(localStorage.getItem(name)||"null"));
   }catch{/* A damaged mirror does not prevent scanning the remaining entries. */}
  }
 }catch{}
 await Promise.allSettled([...recovery.values()].map(async original=>{
  const chunk=await recoveredListen(original),id=listenIdentity(chunk);
  pending.set(id,chunk);legacy.set(id,original);
 }));
 let position=listenDrainPositions.get(accountId);try{position=localStorage.getItem("sakura-v2-listen-drain:"+accountId)||position;}catch{}
 if(!position){const saved=await localRead<unknown>(accountId,"listen-drain-progress").catch(()=>undefined);if(typeof saved==="string")position=saved;}
 const orderKey=(chunk:ListenChunk)=>chunk.eventId+":"+String(chunk.sequence).padStart(6,"0");
 const sorted=[...pending.values()].filter(chunk=>!listenFlights.has(mirrorPrefix+listenIdentity(chunk))).sort((a,b)=>a.eventId<b.eventId?-1:a.eventId>b.eventId?1:a.sequence-b.sequence);
 const index=position?sorted.findIndex(chunk=>orderKey(chunk)>position):0,start=index<0?0:index;
 const ordered=[...sorted.slice(start),...sorted.slice(0,start)];
 let accepted=0,retired=0,offset=0,proceed=true;
 while(offset<Math.min(maxChunks,ordered.length)&&proceed){
  const available=deadline-performance.now();if(available<=0)break;
  const size=listenBatchSizes.get(accountId)||32;
  const batch=ordered.slice(offset,Math.min(offset+size,maxChunks));
  const result=await sendListens(accountId,batch,Math.min(options.timeoutMs??10000,available),legacy);
  if(result.smaller)listenBatchSizes.set(accountId,Math.max(1,Math.floor(batch.length/2)));
  accepted+=result.accepted;retired+=result.retired;proceed=result.proceed;offset+=batch.length;
  const next=orderKey(batch[batch.length-1]);listenDrainPositions.set(accountId,next);
  try{localStorage.setItem("sakura-v2-listen-drain:"+accountId,next);}catch{}
  await localWrite(accountId,"listen-drain-progress",next).catch(()=>{});
 }
 return {accepted,more:proceed&&retired>0&&(!scannedAll||ordered.length>offset)};
}
