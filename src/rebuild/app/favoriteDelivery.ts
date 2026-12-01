import {localEntries,localWrite,offlineDatabase} from "./offline";
import type {FavoriteIntent} from "./favorites";

const mirrorPrefix=(accountId:string)=>"sakura-v2-favorite-delivery:"+accountId+":";
const entryKey=(id:string)=>"favorite-delivery:"+id;
function valid(value:unknown):value is FavoriteIntent{
 const intent=value as FavoriteIntent|undefined;
 return !!intent&&typeof intent.operationId==="string"&&!!intent.operationId&&typeof intent.liked==="boolean"&&typeof intent.track?.id==="string"&&!!intent.track.id&&typeof intent.track.title==="string"&&Array.isArray(intent.track.artists)&&typeof intent.track.reference?.id==="string"&&Number.isSafeInteger(intent.baseRevision)&&intent.baseRevision!>=0;
}
/** A dispatched choice must recover its own receipt before a later choice uses
 * its revision. Keep this small marker even when the pending journal moves on. */
export async function readFavoriteDeliveries(accountId:string){
 const result:Record<string,FavoriteIntent>={};
 const add=(id:string,value:unknown)=>{if(valid(value)&&value.track.id===id&&(!result[id]||(value.createdAt??0)>=(result[id].createdAt??0)))result[id]=value;};
 for(const entry of await localEntries<unknown>(accountId,"favorite-delivery:").catch(()=>[]))add(entry.name.slice("favorite-delivery:".length),entry.value);
 try{const prefix=mirrorPrefix(accountId);for(let index=0;index<localStorage.length;index++){const name=localStorage.key(index);if(name?.startsWith(prefix))add(name.slice(prefix.length),JSON.parse(localStorage.getItem(name)||"null"));}}catch{}
 return result;
}
export async function writeFavoriteDelivery(accountId:string,id:string,intent:FavoriteIntent){
 let mirrored=false;
 try{localStorage.setItem(mirrorPrefix(accountId)+id,JSON.stringify(intent));mirrored=true;}catch{}
 try{await localWrite(accountId,entryKey(id),intent);}catch(error){if(!mirrored)throw error;}
}
export async function clearFavoriteDelivery(accountId:string,id:string,operationId:string){
 let mirrored=false;
 try{const name=mirrorPrefix(accountId)+id,value=JSON.parse(localStorage.getItem(name)||"null");if(!value||value.operationId===operationId)localStorage.removeItem(name);mirrored=true;}catch{}
 try{
  const tx=(await offlineDatabase()).transaction("entries","readwrite"),done=tx.done;void done.catch(()=>{});
  const key="account:"+accountId+":"+entryKey(id),value=await tx.store.get(key) as FavoriteIntent|undefined;
  if(!value||value.operationId===operationId)await tx.store.delete(key);await done;
 }catch(error){if(!mirrored)throw error;}
}
