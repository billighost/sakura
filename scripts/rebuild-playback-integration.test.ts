import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {webcrypto} from "node:crypto";
import test from "node:test";
import ts from "typescript";
import type {MusicState} from "../src/rebuild/app/MusicContext";
import type {MusicTrack} from "../src/rebuild/app/types";
import type {ListeningSession} from "../src/rebuild/app/sessionState";
import {readyPlaybackFor} from "../src/rebuild/app/playbackSource";
import * as queue from "../src/rebuild/app/listeningQueue";
import {SharedFlight} from "../src/rebuild/app/sharedFlight";
import {musicTrack} from "../src/rebuild/app/types";
import {validOfflineAudio} from "../src/rebuild/app/offline";
import {boundedSeekPosition} from "../src/rebuild/app/seekPosition";
import {PlaybackProgressStore} from "../src/rebuild/app/playbackProgress";
import {DownloadSnapshots} from "../src/rebuild/app/downloadSnapshots";
import {musicActions,musicView,type MusicActions,type MusicView} from "../src/rebuild/app/musicView";
import {NextOccurrencePlanner,AutoplayRetryGate} from "../src/rebuild/app/nextOccurrence";
import {indexRecordingBatch} from "../src/rebuild/app/recordingIndexBatch";
import {AccountReadCoordinator} from "../src/rebuild/app/accountReadCoordinator";
import {userIssue,UserFacingError,responseIssue,type FailureKind} from "../src/rebuild/app/errors";
import {audioTechnology} from "../src/rebuild/audio/presets";
import {FEED_DEFAULTS} from "../src/rebuild/app/feedPreferences";
import * as listeningEvidence from "../src/rebuild/app/listeningEvidence";
import * as smartQueueHelpers from "../src/rebuild/app/smartQueue";
import * as autoplayHelpers from "../src/rebuild/app/autoplay";
import * as tasteOrdering from "../src/rebuild/app/tasteOrdering";
import * as personalization from "../src/rebuild/recommendations/personalization";
import {settingsFields,fullSettings,rebasePreferences,preferenceRevision,preferenceFieldRevisions,unacknowledgedPreferences,type PreferenceDraft,type PreferenceSyncMetadata} from "../src/rebuild/app/preferences";
import {favoriteOverlay,mergeFavoriteIntents,mergeFavoriteRevisions,acknowledgeFavorite,type FavoriteIntent,type FavoriteConfirmation} from "../src/rebuild/app/favorites";
import {mergePreferenceIntents,type PreferenceIntent} from "../src/rebuild/app/preferences";
import {validPreferenceReceipt} from "../src/rebuild/app/preferenceReceipt";
import type {UserSettings} from "../src/rebuild/app/types";

const accountId="90000000-0000-4000-8000-000000000001";
const code=ts.transpileModule(readFileSync(new URL("../src/rebuild/app/MusicContext.tsx",import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
async function until(check:()=>boolean){for(let attempt=0;attempt<30;attempt++){if(check())return;await tick();}assert.fail("The player did not reach the expected state.");}
function song(index=1):MusicTrack{
 const id="80000000-0000-4000-8000-"+String(index).padStart(12,"0"),assetId="81000000-0000-4000-8000-"+String(index).padStart(12,"0"),sha256="a".repeat(64);
 return {id,title:"Generated test song "+index,artists:["Local fixture"],artistsComplete:true,artistId:null,albumId:null,albumTitle:null,coverUrl:null,versionLabel:"Original recording",durationMs:180000,reference:{provider:"deezer",id:String(index)},references:[{provider:"deezer",id:String(index)}],readyPlayback:{kind:"stream",delivery:"cdn",assetId,sha256,sizeBytes:900000,mimeType:"audio/mpeg",durationMs:180000,url:`https://res.cloudinary.com/sakura/video/upload/v123/sakura/v2/audio/${id}/${sha256}.mp3`,fallbackUrl:`/api/v2/recordings/${id}/audio?assetId=${assetId}`}};
}

/** Runs the real provider with deterministic media, storage and React host adapters. */
async function player(options:{verifiedAccountId?:string;rememberedAccountId?:string;deviceData?:Record<string,unknown>;deferOptionalDeviceReads?:boolean;beforeBootstrap?:(state:{getState:()=>MusicState;deviceReads:Array<{owner:string;key:string}>})=>Promise<void>;deferSpeculative?:boolean;connection?:{saveData?:boolean;effectiveType?:string};random?:()=>number;deferInitialTaste?:boolean;startupPromiseFailure?:boolean;rejectFallbackOnce?:boolean;startupRace?:boolean;deferFirstChunk?:boolean;rejectPlay?:boolean;deferRegistration?:boolean;failFallbackBeforeMetadata?:boolean;bridge?:boolean;deferResolve?:boolean;offline?:boolean;deferMetadata?:boolean;deferSmartQueue?:boolean;smartTracks?:MusicTrack[];recordListening?:boolean;clock?:boolean;remoteSettings?:Record<string,unknown>;preferenceDraft?:PreferenceDraft;deferSettingsPatch?:boolean;deferHistoryClear?:boolean;deferFavoriteStorage?:boolean;failFavoriteStorage?:boolean;readingWarmupWait?:Promise<void>;favoriteReceipt?:{liked?:boolean;operationId?:string;accepted?:boolean};favoriteResponse?:(change:{recordingId:string;liked:boolean;operationId:string})=>unknown;autoplay?:boolean;unsupportedMediaAction?:string}={}){
 let holdTaste=options.deferInitialTaste===true;const tasteRequests:Array<(response:unknown)=>void>=[];
 let remoteTaste:Record<string,unknown>={feedback:[],tasteEvidence:[],historyClearedAt:null};const historyClears:Array<{accountId:string;period:string;cutoff:number}>=[],historyClearResolvers:Array<()=>void>=[];
 let remoteSettings:Record<string,unknown>={privateSession:!options.recordListening,revision:0,...options.remoteSettings},preferenceDraft=options.preferenceDraft;
 const remoteFavorites=new Set<string>();const favoriteWrites:Array<Record<string,FavoriteIntent>>=[],favoriteRequests:Array<{recordingId:string;liked:boolean;operationId:string}>=[],favoriteAcks:string[]=[],favoriteStorageWaiters:Array<()=>void>=[];let holdFavorites=options.deferFavoriteStorage;
 const settingsRequests:Array<{body:Record<string,unknown>;resolve:(response:unknown)=>void;reject:(error:unknown)=>void}>=[];
 const invalidations:Array<{accountId:string;prefix:string;dropData:boolean}>=[];const deviceReads:Array<{owner:string;key:string}>=[],optionalReadWaiters:Array<{owner:string;key:string;resolve:(value:unknown)=>void}>=[];
 let elapsed=0,syncElapsed=0;const delivered:Array<Record<string,unknown>>=[];
 let viewValue:MusicView,actionsValue:MusicActions,downloadValue:DownloadSnapshots;
 const viewProvider=()=>null,intervalCallbacks=new Map<number,{callback:()=>void;delay:number}>();let intervalSequence=0;
 const speculative:Array<{track:MusicTrack;signal:AbortSignal;priority:number;complete:()=>void}>=[],lyricPrefetches:Array<{track:MusicTrack;signal:AbortSignal}>=[];
 const preferredWarmups:Array<{track:MusicTrack;preferences:{japaneseReading?:boolean;lyricReading?:boolean};signal:AbortSignal;accountId?:string|null}>=[];
 const smartRequests:Array<{body:{scope:string;recordingIds?:string[]};resolve:(response:unknown)=>void}>=[];
 const states:unknown[]=[],refs:Array<{current:unknown}>=[],requests:string[]=[],requestOwners:Array<string|undefined>=[],saved=new Map<string,unknown>();
 const hooks:Array<{deps:unknown[]|undefined;cleanup?:()=>void}>=[],pendingEffects:Array<{slot:number;effect:()=>void|(()=>void)}>=[];
 const windowEvents=new Map<string,Set<()=>void>>(),documentEvents=new Map<string,Set<()=>void>>(),timers=new Set<ReturnType<typeof setTimeout>>(),timerCallbacks=new Map<ReturnType<typeof setTimeout>,{callback:()=>void;delay:number}>();
 const registrations:Array<{accountId:string;track:MusicTrack;ensure:(offset:number,signal:AbortSignal)=>Promise<unknown>;resolve?:(url:string|undefined)=>void}>=[],resolvers:Array<{track:MusicTrack;resolve:(result:unknown)=>void;reject:(error:unknown)=>void;signal:AbortSignal}>=[],ensured:Array<{id:string;offset:number;signal?:AbortSignal}>=[];
 const soundModes:string[]=[];
 const prepares:string[]=[],enqueues:Array<{id:string;requested:boolean}>=[],priorities:Array<{recordingIds:string[];currentId?:string}>=[],preparationPinReleases:string[]=[],disposed:string[]=[],objectUrls:string[]=[],revokedUrls:string[]=[],partials=new Map<string,{fingerprint:{assetId:string;sizeBytes:number;sha256:string};blob:Blob;cachedSeconds:number}>();
 const managers:Manager[]=[];const downloadResolvers:Array<(track:MusicTrack,signal:AbortSignal,options?:{refresh?:boolean})=>Promise<{url:string}>>=[];
 const chunkWaiters:Array<{resolve:()=>void;signal?:AbortSignal}>=[];
 let restoreSession:((state:ListeningSession)=>void)|undefined;
 const entries:Record<string,{recordingId:string;requested:boolean;status:string;track:MusicTrack}>={};
 const accountEntries=new Map([[accountId,entries]]),accountStorage=new Map([[accountId,saved]]);
 let providerCalls=0;
 let media:FixtureAudio|undefined,revocations=0,closed=false,renderQueued=false,stateSlot=0,refSlot=0,effectSlot=0,profileId=options.verifiedAccountId||accountId,loggedOut=false,value:MusicState;
 const mediaActions=new Map<MediaSessionAction,MediaSessionActionHandler>();
 const publishedActions=new Map<string,Set<MediaSessionAction>>();
 const navigator={onLine:!options.offline,connection:options.connection,mediaSession:{metadata:null,playbackState:"none",publishedActions,setActionHandler(name:MediaSessionAction,handler:MediaSessionActionHandler|null){
  if(name===options.unsupportedMediaAction)throw new Error("Unsupported action");
  if(handler)mediaActions.set(name,handler);else mediaActions.delete(name);
  if(handler&&media?.src&&!media.paused){const actions=publishedActions.get(media.src)??new Set();actions.add(name);publishedActions.set(media.src,actions);}
 }}};
 const location={origin:"https://sakura.example",href:"https://sakura.example/library",pathname:"/library"};
 const noop=()=>{},asyncNoop=async()=>{},exports:Record<string,unknown>={};
 const events=(handlers:Map<string,Set<()=>void>>)=>({addEventListener(name:string,listener:()=>void){const group=handlers.get(name)||new Set();group.add(listener);handlers.set(name,group);},removeEventListener(name:string,listener:()=>void){handlers.get(name)?.delete(listener);}});
 function scheduleRender(){if(closed||renderQueued)return;renderQueued=true;queueMicrotask(()=>{renderQueued=false;if(!closed)render();});}
 const react={useCallback:(callback:unknown)=>callback,createContext:(initial:unknown)=>{const context:{current:unknown;Provider?:unknown}={current:initial};context.Provider={fixtureContext:context};return context;},useContext:(context:{current:unknown})=>context.current,useSyncExternalStore:(_subscribe:unknown,snapshot:()=>unknown)=>snapshot(),useState(initial:unknown){const slot=stateSlot++;if(slot>=states.length)states[slot]=initial;return [states[slot],(next:unknown)=>{const previous=states[slot],value=typeof next==="function"?(next as (previous:unknown)=>unknown)(previous):next;if(!Object.is(previous,value)){states[slot]=value;scheduleRender();}}];},useRef(current:unknown){const slot=refSlot++;return refs[slot]||(refs[slot]={current});},useEffect(effect:()=>void|(()=>void),deps?:unknown[]){const slot=effectSlot++,previous=hooks[slot];if(!previous||!deps||deps.length!==previous.deps?.length||deps.some((dep,index)=>!Object.is(dep,previous.deps?.[index])))pendingEffects.push({slot,effect});hooks[slot]={deps,cleanup:previous?.cleanup};}};
 const mediaHistory:FixtureAudio[]=[];
 function captureMedia(audio:FixtureAudio){media=audio;mediaHistory.push(audio);}
 class FixtureAudio {
  private address="";preload="";volume=.8;muted=false;seeking=false;paused=true;ended=false;currentTime=0;duration=Number.NaN;playbackRate=1;defaultPlaybackRate=1;preservesPitch=true;rejectNextPlay=false;error:{code:number}|null=null;
  fallbackRejected=false;loads:string[]=[];listeners=new Map<string,Set<{listener:()=>void;once:boolean}>>();
  constructor(){captureMedia(this);}
  get src(){return this.address;}set src(address:string){this.address=address?new URL(address,location.href).href:"";}
  addEventListener(name:string,listener:()=>void,options?:{once?:boolean}){const group=this.listeners.get(name)||new Set();group.add({listener,once:!!options?.once});this.listeners.set(name,group);}
  removeEventListener(name:string,listener:()=>void){for(const item of this.listeners.get(name)||[])if(item.listener===listener)this.listeners.get(name)?.delete(item);}
  emit(name:string){if(name==="ended"){this.paused=true;this.ended=true;}for(const item of [...this.listeners.get(name)||[]]){if(item.once)this.listeners.get(name)?.delete(item);item.listener();}}
  pause(){if(!this.paused)queueMicrotask(()=>this.emit("pause"));this.paused=true;}
  removeAttribute(name:string){if(name==="src")this.src="";}
  metadata(){this.duration=180;this.emit("loadedmetadata");}
  load(){this.loads.push(this.src);this.error=null;this.ended=false;this.currentTime=0;this.duration=Number.NaN;const address=this.src;if(!address||options.deferMetadata||options.failFallbackBeforeMetadata&&address.includes("/api/v2/recordings/"))return;queueMicrotask(()=>{if(this.src===address)this.metadata();});}
  networkFailure(code=2){this.error={code};this.emit("error");}
  async play(){if(options.rejectFallbackOnce&&!this.fallbackRejected&&this.src.includes("/api/v2/recordings/")){this.fallbackRejected=true;throw new DOMException("The fallback connection briefly stopped","NetworkError");}if(options.startupPromiseFailure&&this.src.includes("/_sakura/audio/")){this.error={code:4};throw new DOMException("The initial transport stopped","NotSupportedError");}if(options.startupRace&&this.src.includes("/_sakura/audio/")){this.networkFailure(4);throw new DOMException("The initial transport stopped","NotSupportedError");}if(this.rejectNextPlay){this.rejectNextPlay=false;throw new Error("The generated media source cannot resume.");}if(options.rejectPlay||options.failFallbackBeforeMetadata&&this.src.includes("/api/v2/recordings/"))throw new Error("The generated media source cannot start.");if(options.startupRace)await tick();this.ended=false;this.paused=false;this.emit("playing");}
 }
 class Manager {
  constructor(private options:{accountId:string;onChange:(value:unknown)=>void;resolve:(track:MusicTrack,signal:AbortSignal,options?:{refresh?:boolean})=>Promise<{url:string}>}){downloadResolvers.push(options.resolve);managers.push(this);}
  private get records(){let records=accountEntries.get(this.options.accountId);if(!records){records={};accountEntries.set(this.options.accountId,records);}return records;}
  async hydrate(){this.options.onChange({...this.records});}
  async prepareFull(track:MusicTrack,signal:AbortSignal){signal.throwIfAborted();const audio=accountStorage.get(this.options.accountId)?.get("audio:"+track.id);if(!validOfflineAudio(audio))throw new Error("Complete fixture audio is missing.");return {audio,release:()=>{}};}
  async remove(id:string){delete this.records[id];accountStorage.get(this.options.accountId)?.delete("audio:"+id);this.options.onChange({...this.records});}
  async cancel(id:string){delete this.records[id];this.options.onChange({...this.records});}
  setPriorities(recordingIds:string[],currentId?:string){priorities.push({recordingIds:[...recordingIds],currentId});}
  enqueue(track:MusicTrack,{requested}:{requested:boolean}){enqueues.push({id:track.id,requested});this.records[track.id]={recordingId:track.id,requested:this.records[track.id]?.requested||requested,status:"downloading",track};this.options.onChange({...this.records});return Promise.resolve();}
  enqueueSpeculative(track:MusicTrack,{signal,priority}:{signal:AbortSignal;priority:number}){signal.throwIfAborted();const promise=new Promise<void>((resolve,reject)=>{const complete=()=>{signal.removeEventListener("abort",abort);resolve();},abort=()=>reject(signal.reason);speculative.push({track,signal,priority,complete});signal.addEventListener("abort",abort,{once:true});if(!options.deferSpeculative)complete();});return promise;}
  async prepare(id:string){if(!this.records[id]?.requested){prepares.push(id);if(this.records[id])this.records[id].status="prepared";this.options.onChange({...this.records});}}
  ensureChunk(id:string,offset:number,signal?:AbortSignal){ensured.push({id,offset,signal});return options.deferFirstChunk?new Promise<void>((resolve,reject)=>{chunkWaiters.push({resolve,signal});signal?.addEventListener("abort",()=>reject(signal.reason),{once:true});}):Promise.resolve();}
  ensureOpeningChunk(id:string,signal:AbortSignal,offset=0){return this.ensureChunk(id,offset,signal);}
  ensurePlaybackOpening(id:string,signal:AbortSignal){return this.ensureOpeningChunk(id,signal);}
  warmPlaybackPosition(){return Promise.resolve();}
  getPartial(id:string){return Promise.resolve(this.options.accountId===accountId?partials.get(id):undefined);}
  playbackSourceFor(id:string){const partial=this.options.accountId===accountId?partials.get(id):undefined;if(!partial)return;const track=song(Number.parseInt(id.slice(-12),10)),url="/api/v2/recordings/"+id+"/audio?assetId="+partial.fingerprint.assetId;return {track,url,fallbackUrl:url,...partial.fingerprint};}
   async releasePreparationPins(){preparationPinReleases.push(this.options.accountId);}
  dispose(){disposed.push(this.options.accountId);}
  publish(){this.options.onChange({...this.records});}
 }
 const resolved=(track:MusicTrack)=>({status:"resolved",recording:{recordingId:track.id,references:track.references,reference:track.reference,metadata:{title:track.title,artists:track.artists,durationMs:track.durationMs}},playback:track.readyPlayback});
 const modules:Record<string,unknown>={
  "./playbackProgress":{PlaybackProgressStore},
  "./downloadSnapshots":{DownloadSnapshots},"./musicView":{musicActions,musicView,MusicViewProvider:viewProvider},"./nextOccurrence":{NextOccurrencePlanner:class extends NextOccurrencePlanner{reserve(policy:Parameters<NextOccurrencePlanner["reserve"]>[0]){return super.reserve(policy,options.random);}},AutoplayRetryGate},"./recordingIndexBatch":{indexRecordingBatch},
  "./accountReadCoordinator":{AccountReadCoordinator:class extends AccountReadCoordinator{constructor(owner:string){super(owner,{now:()=>syncElapsed,channel:null,locks:null,storage:null});}}},
  "./clientPerformance":{beginClientJourney:()=>{},finishClientJourney:()=>{}},
  "./feedPreferences":{FEED_DEFAULTS},"./listeningEvidence":listeningEvidence,"./smartQueue":smartQueueHelpers,"./autoplay":{...autoplayHelpers,needsAutoplay:(entries:Parameters<typeof autoplayHelpers.needsAutoplay>[0],currentId:string|null)=>options.autoplay===true&&autoplayHelpers.needsAutoplay(entries,currentId)},"./tasteOrdering":tasteOrdering,"../recommendations/personalization":personalization,
  react,"react/jsx-runtime":{jsx:(_type:unknown,props:unknown)=>{const provider=_type as {fixtureContext?:{current:unknown}};if(provider?.fixtureContext)provider.fixtureContext.current=(props as {value:unknown}).value;if(_type===viewProvider){const values=props as {view:MusicView;actions:MusicActions;downloads:DownloadSnapshots};viewValue=values.view;actionsValue=values.actions;downloadValue=values.downloads;}return props;}},"next-auth/react":{signOut:async()=>{loggedOut=true;}},"./types":{musicTrack},
  "./errors":{requestJson:async(path:string,init:RequestInit={},scope?:{accountId?:string})=>{requests.push(path);requestOwners.push(scope?.accountId);if(path==="/api/v2/bootstrap"||path==="/api/v2/profile"){if(path==="/api/v2/bootstrap")await options.beforeBootstrap?.({getState:()=>value,deviceReads});if(!navigator.onLine)throw new Error("Offline profile request");return {profile:{id:profileId}};}if(path==="/api/v2/taste"){if(holdTaste){holdTaste=false;return new Promise(resolve=>tasteRequests.push(resolve));}return remoteTaste;}if(path==="/api/v2/library/state")return {favoriteStates:Object.fromEntries([...remoteFavorites].map(id=>[id,{liked:true,revision:1}]))};if(path==="/api/v2/library"){const change=JSON.parse(String(init.body));favoriteRequests.push(change);const receipt=await (options.favoriteResponse?options.favoriteResponse(change):{...change,accepted:true,revision:Number(change.baseRevision??0)+1,...options.favoriteReceipt}) as {liked?:boolean;accepted?:boolean};if(receipt?.accepted===true&&typeof receipt.liked==="boolean"){if(receipt.liked)remoteFavorites.add(change.recordingId);else remoteFavorites.delete(change.recordingId);}return receipt;}if(path==="/api/v2/settings"){if(!init.body)return {settings:remoteSettings};const body=JSON.parse(String(init.body));if(options.deferSettingsPatch)return new Promise((resolve,reject)=>settingsRequests.push({body,resolve,reject}));const {expectedRevision,...patch}=body;if(expectedRevision!==undefined&&expectedRevision!==remoteSettings.revision)throw Object.assign(new UserFacingError(responseIssue(409,null)),{status:409});remoteSettings={...remoteSettings,...patch,revision:Number(remoteSettings.revision)+1,fieldRevisions:{...preferenceFieldRevisions(remoteSettings),...Object.fromEntries(Object.keys(patch).map(key=>[key,Number(remoteSettings.revision)+1]))}};return {settings:remoteSettings};}if(path==="/api/v2/smart-queue"){const body=JSON.parse(String(init.body));const tracks=(options.smartTracks||[song(4),song(5)]).map(track=>resolved(track).recording);return options.deferSmartQueue?new Promise(resolve=>smartRequests.push({body,resolve})):{tracks,reason:"Chosen from your fixture listening"};}if(path==="/api/auth/session")return loggedOut?{}:{user:{id:profileId}};if(path==="/api/v2/recordings/resolve"){const track=song(Number(JSON.parse(String(init.body)).reference.id));return options.deferResolve?new Promise((resolve,reject)=>resolvers.push({track,resolve,reject,signal:init.signal!})):resolved(track);}throw new Error("Unexpected request "+path);},userIssue,userMessage:(error:Error)=>error.message,UserFacingError,responseIssue},
  "./preferenceReceipt":{validPreferenceReceipt},
  "./preferences":{mergePreferenceIntents,acknowledgePreferenceIntents:async(_owner:string,operations:Record<string,PreferenceIntent>)=>{for(const intent of Object.values(operations))saved.set("preference-ack:"+intent.operationId,{...intent});},createPreferenceIntents:(_owner:string,patch:Partial<UserSettings>,metadata?:PreferenceSyncMetadata)=>Object.fromEntries(Object.entries(patch).map(([field,value])=>[field,{operationId:webcrypto.randomUUID(),field,value,createdAt:Date.now(),baseValue:metadata?.baseSettings?.[field as keyof UserSettings]??metadata?.serverSettings?.[field as keyof UserSettings],baseRevision:metadata?.baseFieldRevisions?.[field]??metadata?.serverFieldRevisions?.[field]??0}])) as Record<string,PreferenceIntent>,cachedPreferences:()=>preferenceDraft?.settings||{privateSession:!options.recordListening},settingsFields,fullSettings,rebasePreferences,preferenceRevision,preferenceFieldRevisions,readPreferenceDraft:async(owner:string)=>{deviceReads.push({owner,key:"preference-draft"});return preferenceDraft;},writePreferenceDraft:async(_owner:string,settings:UserSettings,pending:boolean,pendingPatch:Partial<UserSettings>,metadata?:PreferenceSyncMetadata)=>{preferenceDraft={settings,pending,pendingPatch,savedAt:Date.now(),...metadata};},unacknowledgedPreferences},
  "./favorites":{mergeFavoriteRevisions,createFavoriteIntent:(_owner:string,track:MusicTrack,liked:boolean,baseRevision:number)=>({track,liked,baseRevision,operationId:webcrypto.randomUUID(),createdAt:Date.now()}),readFavoriteDraft:async(owner:string)=>{deviceReads.push({owner,key:"favorite-draft"});return accountStorage.get(owner)?.get("favorite-draft");},writeFavoriteDraft:async(_owner:string,liked:Iterable<string>,pending:Record<string,FavoriteIntent>,revisions?:Record<string,number>)=>{saved.set("favorite-draft",{likedIds:[...liked],pending:{...pending},revisions:{...revisions}});if(!Object.keys(pending).length)return;favoriteWrites.push({...pending});if(options.failFavoriteStorage)throw new UserFacingError({kind:"storage",title:"Favorites could not be saved",message:"Storage unavailable",action:"Check storage"});if(holdFavorites)await new Promise<void>(resolve=>favoriteStorageWaiters.push(resolve));},favoriteOverlay,mergeFavoriteIntents,acknowledgeFavorite,acknowledgeFavoriteDraft:async(_owner:string,operationId:string,confirmation?:FavoriteConfirmation)=>{favoriteAcks.push(operationId);saved.set("favorite-confirmation:"+operationId,confirmation);}},
  "./favoriteDelivery":{readFavoriteDeliveries:async(owner:string)=>Object.fromEntries([...(accountStorage.get(owner)||new Map())].filter(([name])=>String(name).startsWith("favorite-delivery:")).map(([name,intent])=>[String(name).slice("favorite-delivery:".length),intent])),writeFavoriteDelivery:async(owner:string,id:string,intent:FavoriteIntent)=>{accountStorage.get(owner)!.set("favorite-delivery:"+id,intent);},clearFavoriteDelivery:async(owner:string,id:string)=>{accountStorage.get(owner)!.delete("favorite-delivery:"+id);}},
  "./downloadEngine":{DurableDownloadManager:Manager},"./sharedFlight":{SharedFlight},
  "../player/offlineArtwork":{warmResourceArtwork:noop},
  "../player/useLyrics":{prefetchLyrics:async(track:MusicTrack,signal:AbortSignal)=>{lyricPrefetches.push({track,signal});},prefetchPreferredReadings:async(track:MusicTrack,preferences:{japaneseReading?:boolean;lyricReading?:boolean},signal:AbortSignal,accountId?:string|null)=>{preferredWarmups.push({track,preferences:{...preferences},signal,accountId});lyricPrefetches.push({track,signal});if(options.readingWarmupWait)await options.readingWarmupWait;}},"./partialPlayback":{revokePartialPlaybackUrl:(url:string)=>{if(new URL(url,location.href).pathname.startsWith("/_sakura/audio/"))revocations++;},partialPlaybackUrl:async(accountId:string,source:{track:MusicTrack},ensure:(offset:number,signal:AbortSignal)=>Promise<unknown>)=>{if(options.bridge===false)return;const registration={accountId,track:source.track,ensure};registrations.push(registration);return options.deferRegistration?new Promise<string|undefined>(resolve=>Object.assign(registration,{resolve})):"https://sakura.example/_sakura/audio/fixture";},revokePartialPlayback:()=>{revocations++;}},
  "./listeningSync":{ListeningSync:class{constructor(_owner:string,_device:string,restore:(state:ListeningSession)=>void){restoreSession=restore;}start=asyncNoop;stop=noop;refresh=asyncNoop;flush=asyncNoop;change=noop;},deviceIdentity:()=>"fixture"},"./sessionState":{sessionState:()=>({})},
  "../audio/engine":{MediaAudioEngine:class{initialized=false;requiresVolumeGraph=false;setVolume(){}resume(){return Promise.resolve();}setMode(mode:string){soundModes.push(mode);this.initialized ||= mode!=="none";return Promise.resolve();}dispose(){}}},"../audio/presets":{audioTechnology},
  "./playbackSource":{readyPlaybackFor},"./seekPosition":{boundedSeekPosition},"./recordingJob":{waitForRecording:async(result:unknown)=>result},"./resources":{clearResources:noop,invalidateResources:(accountId:string,prefix="/api/v2/",dropData=false)=>invalidations.push({accountId,prefix,dropData})},"./listeningQueue":queue,
  "./offline":{localRead:async(owner:string,key:string)=>{deviceReads.push({owner,key});if(options.deferOptionalDeviceReads&&["personalization-evidence","smart-parked-picks"].includes(key))return new Promise(resolve=>optionalReadWaiters.push({owner,key,resolve}));return accountStorage.get(owner)?.get(key);},localWrite:async(owner:string,key:string,entry:unknown)=>{let storage=accountStorage.get(owner);if(!storage){storage=new Map();accountStorage.set(owner,storage);}storage.set(key,entry);},rememberAccount:asyncNoop,lastAccount:async()=>({id:options.rememberedAccountId||profileId}),forgetActiveAccount:asyncNoop,drainListen:asyncNoop,clearListeningOutbox:async(accountId:string,period:string,cutoff:number)=>{historyClears.push({accountId,period,cutoff});if(options.deferHistoryClear)await new Promise<void>(resolve=>historyClearResolvers.push(resolve));},deliverListen:async(_owner:string,chunk:Record<string,unknown>)=>{delivered.push(chunk);return true;},queueListen:async(_owner:string,chunk:Record<string,unknown>)=>{delivered.push(chunk);return true;},savedAudioMetadata:async(owner:string)=>[...(accountStorage.get(owner)||new Map())].filter(([key,value])=>String(key)==="audio:"+(value as {track?:MusicTrack})?.track?.id&&validOfflineAudio(value)).map(([,value])=>value),validOfflineAudio},
 };
 const requestAdapter=modules["./errors"] as {requestJson:(path:string,init?:RequestInit,scope?:{accountId?:string})=>Promise<unknown>},ordinaryRequest=requestAdapter.requestJson;
 requestAdapter.requestJson=async(path,init,scope)=>{const pages=saved.get("library-pages") as unknown[]|undefined;if(path==="/api/v2/library/state"&&pages?.length){requests.push(path);requestOwners.push(scope?.accountId);const states:Record<string,{liked:boolean;revision:number}>={};for(const page of pages as Array<{favoriteStates:typeof states}>){for(const [id,state]of Object.entries(page.favoriteStates||{}))if(!states[id]||state.revision>states[id].revision)states[id]=state;}saved.delete("library-pages");return {favoriteStates:states};}return ordinaryRequest(path,init,scope);};
 class FixtureUrl extends URL {static createObjectURL(blob:Blob){const url=URL.createObjectURL(blob);objectUrls.push(url);return url;}static revokeObjectURL(url:string){revokedUrls.push(url);URL.revokeObjectURL(url);}}
 const context=vm.createContext({exports,module:{exports},require:(name:string)=>{assert.ok(name in modules,"Unexpected player dependency "+name);return modules[name];},Audio:FixtureAudio,MediaMetadata:class{constructor(value:unknown){Object.assign(this,value);}},navigator,location,document:{visibilityState:"visible",...events(documentEvents)},window:{...events(windowEvents),dispatchEvent(event:Event){for(const listener of windowEvents.get(event.type)||[])(listener as (event:Event)=>void)(event);return true;}},CustomEvent,URL:FixtureUrl,Blob,Headers,AbortController,DOMException,crypto:webcrypto,performance:options.clock?{now:()=>elapsed}:performance,queueMicrotask,Map,Set,setInterval:(callback:()=>void,delay:number)=>{const id=++intervalSequence;intervalCallbacks.set(id,{callback,delay});return id;},clearInterval:(id:number)=>intervalCallbacks.delete(id),setTimeout:(callback:()=>void,delay:number)=>{const timer=setTimeout(()=>{timerCallbacks.delete(timer);timers.delete(timer);callback();},delay);timers.add(timer);timerCallbacks.set(timer,{callback,delay});return timer;},clearTimeout:(timer:ReturnType<typeof setTimeout>)=>{clearTimeout(timer);timers.delete(timer);timerCallbacks.delete(timer);}});
 for(const [key,data] of Object.entries(options.deviceData||{}))saved.set(key,data);vm.runInContext(code,context);
 function render(){providerCalls++;stateSlot=0;refSlot=0;effectSlot=0;pendingEffects.length=0;value=(exports.MusicProvider as (props:unknown)=>{value:MusicState})({children:null}).value;for(const {slot,effect}of [...pendingEffects]){hooks[slot].cleanup?.();hooks[slot].cleanup=effect()||undefined;}}
 render();await until(()=>value.booting===false);await tick();
 saved.set("restore-session",(state:ListeningSession)=>restoreSession?.(state));
 return {get providerCalls(){return providerCalls;},get view(){return viewValue;},get actions(){return actionsValue;},get downloadStore(){return downloadValue;},get progressStore(){return (exports.usePlaybackProgressStore as ()=>PlaybackProgressStore)();},speculative,lyricPrefetches,preferredWarmups,deviceReads,optionalReadWaiters,advanceSync(ms:number){syncElapsed+=ms;},async fireInterval(delay:number){const intervals=[...intervalCallbacks.values()].filter(value=>value.delay===delay);for(const interval of intervals)interval.callback();await tick();await tick();return intervals.length;},async freeze(){for(const handler of documentEvents.get("freeze")||[])handler();await tick();},async visibility(hidden:boolean){(context.document as {visibilityState:string}).visibilityState=hidden?"hidden":"visible";for(const handler of documentEvents.get("visibilitychange")||[])handler();await tick();await tick();},publishDownloadProgress(id:string,bytes:number){entries[id]={...entries[id],downloadedBytes:bytes} as typeof entries[string];for(const manager of managers)manager.publish();},favoriteWrites,favoriteRequests,favoriteAcks,releaseFavoriteStorage(){holdFavorites=false;for(const release of favoriteStorageWaiters)release();},mediaActions,soundModes,chunkWaiters,holdTaste(){holdTaste=true;},resolveTaste(data:Record<string,unknown>){tasteRequests.at(-1)!(data);},resolveHistoryClear(index=historyClearResolvers.length-1){historyClearResolvers[index]();},invalidations,async pollTaste(){syncElapsed+=15000;const before=requests.filter(path=>path==="/api/v2/taste").length;for(const listener of windowEvents.get("focus")||[])listener();await until(()=>requests.filter(path=>path==="/api/v2/taste").length>before);await tick();await tick();},remoteChoice(patch:Record<string,unknown>){remoteSettings={...remoteSettings,...patch,revision:Number(remoteSettings.revision)+1,fieldRevisions:{...preferenceFieldRevisions(remoteSettings),...Object.fromEntries(Object.keys(patch).map(key=>[key,Number(remoteSettings.revision)+1]))}};},get preferenceDraft(){return preferenceDraft;},settingsRequests,resolveSettings(index=settingsRequests.length-1){const {expectedRevision,...patch}=settingsRequests[index].body;void expectedRevision;remoteSettings={...remoteSettings,...patch,revision:Number(remoteSettings.revision)+1,fieldRevisions:{...preferenceFieldRevisions(remoteSettings),...Object.fromEntries(Object.keys(patch).map(key=>[key,Number(remoteSettings.revision)+1]))}};settingsRequests[index].resolve({settings:remoteSettings});},conflictSettings(patch:Record<string,unknown>,index=settingsRequests.length-1){remoteSettings={...remoteSettings,...patch,revision:Number(remoteSettings.revision)+1,fieldRevisions:{...preferenceFieldRevisions(remoteSettings),...Object.fromEntries(Object.keys(patch).map(key=>[key,Number(remoteSettings.revision)+1]))}};settingsRequests[index].reject(Object.assign(new UserFacingError(responseIssue(409,null)),{status:409}));},delivered,advance(ms:number){elapsed+=ms;media!.currentTime+=ms/1000;},dispatch(name:string,detail:Record<string,unknown>){for(const listener of windowEvents.get(name)||[])(listener as (event:Event)=>void)(new CustomEvent(name,{detail}));},timerFor(delay:number){return [...timerCallbacks].find(([,entry])=>entry.delay===delay)?.[0];},async fireTimer(delay:number){const scheduled=[...timerCallbacks].find(([,entry])=>entry.delay===delay);if(!scheduled)return false;const [timer,{callback}]=scheduled;clearTimeout(timer);timers.delete(timer);timerCallbacks.delete(timer);callback();await tick();return true;},setWallClock(now:number){vm.runInContext("Date.now = () => " + now,context);},get value(){return value;},states,requests,requestOwners,smartRequests,historyClears,setTaste(data:Record<string,unknown>){remoteTaste=data;},resolveSmart(tracks:MusicTrack[],index=smartRequests.length-1){smartRequests[index].resolve({tracks:tracks.map(track=>resolved(track).recording),reason:"Chosen fixture songs"});},get media(){return media!;},mediaHistory,prepares,enqueues,priorities,preparationPinReleases,entries,saved,disposed,objectUrls,revokedUrls,registrations,resolvers,downloadResolvers,ensured,partials,navigator,location,get revocations(){return revocations;},get registrationPending(){return !!registrations.at(-1)?.resolve;},register(url:string|undefined,index=registrations.length-1){registrations[index]?.resolve?.(url);},resolve(index=resolvers.length-1,track=resolvers[index].track){resolvers[index].resolve(resolved(track));},rejectResolve(index=resolvers.length-1,error:unknown=new Error("Temporary network failure")){resolvers[index].reject(error);},async profile(id:string){profileId=id;value.retryConnection();await until(()=>value.account?.id===id);await tick();},async connection(online:boolean){navigator.onLine=online;for(const handler of windowEvents.get(online?"online":"offline")||[])handler();await tick();},close(){closed=true;for(const hook of hooks.toReversed())hook.cleanup?.();for(const timer of timers)clearTimeout(timer);for(const url of objectUrls)URL.revokeObjectURL(url);}};
}

test("media progress updates timeline subscribers without invoking another provider render",async()=>{
 const p=await player();try{
  p.value.play(song());await until(()=>p.value.status==="playing");await tick();await tick();
  const music=p.value,store=p.progressStore,calls=p.providerCalls;assert.ok(store);assert.equal(store,music.playbackProgress);
  const original=store.getSnapshot();let updates=0;
  const unsubscribe=store.subscribe(()=>updates++);
  for(let index=1;index<=60;index++){p.media.currentTime=index/4;p.media.emit("timeupdate");await tick();}
  assert.equal(p.value,music,"Scrolling screens keep the same context value throughout media ticks");
  assert.equal(p.providerCalls,calls,"The real provider function is not called during media progress");
  assert.equal(updates,60);assert.equal(store.getSnapshot().positionMs,15000);assert.equal(music.positionMs,15000);
  assert.equal(original.positionMs,0,"Previously read snapshots do not mutate");
  p.media.emit("timeupdate");await tick();assert.equal(updates,60,"Duplicate media events do not notify subscribers");
  p.value.seek(72000);await tick();assert.equal(store.getSnapshot().positionMs,72000);assert.equal(updates,61);
  assert.equal(p.value,music,"Seeking updates only progress when playback status is unchanged");
  assert.equal(p.providerCalls,calls,"Seeking does not invoke the provider again");
  unsubscribe();p.media.currentTime=73;p.media.emit("timeupdate");await tick();assert.equal(updates,61);
  assert.equal(music.positionMs,73000);assert.equal(music.durationMs,180000);
 }finally{p.close();}
});

test("performance: byte progress and media clocks preserve core view and live action identities",async()=>{
 const p=await player({bridge:false});try{
  p.actions.play(song());await until(()=>p.value.status==="playing");p.actions.requestDownload(song(9));await until(()=>p.entries[song(9).id]?.requested);await tick();
  const view=p.view,actions=p.actions,music=p.value,calls=p.providerCalls,store=p.downloadStore;
  let bytes=0,membership=0;const unsubscribe=store.subscribeEntry(song(9).id,()=>bytes++),stopMembership=store.subscribeMembership(()=>membership++);
  p.publishDownloadProgress(song(9).id,100);await tick();p.publishDownloadProgress(song(9).id,200);await tick();
  assert.equal(store.getEntry(song(9).id)?.downloadedBytes,200);assert.equal(bytes,2);assert.equal(membership,0);
  assert.equal(p.providerCalls,calls);assert.equal(p.value,music);assert.equal(p.view,view);assert.equal(p.actions,actions);
  for(let index=1;index<=20;index++){p.media.currentTime=index;p.media.emit("timeupdate");await tick();}
  assert.equal(p.view,view);assert.equal(p.actions,actions);assert.equal(p.providerCalls,calls);
  actions.pause();await until(()=>p.value.status==="paused");assert.equal(p.actions,actions,"Stable action proxies use the latest playback state");
  unsubscribe();stopMembership();
 }finally{p.close();}
});

test("performance: passive synchronization keeps its fifteen-second reconciliation boundary",async()=>{
 const p=await player({remoteSettings:{japaneseReading:false}});try{
  await until(()=>p.value.settings.japaneseReading===false);
  const paths=["/api/v2/settings","/api/v2/library/state","/api/v2/taste"];
  const counts=()=>paths.map(path=>p.requests.filter(request=>request===path).length),initial=counts();
  p.remoteChoice({japaneseReading:true});assert.ok(await p.fireInterval(15000)>=1);assert.deepEqual(counts(),initial);
  p.advanceSync(14999);await p.fireInterval(15000);assert.deepEqual(counts(),initial);assert.equal(p.value.settings.japaneseReading,false);
  p.advanceSync(1);await p.fireInterval(15000);await until(()=>p.value.settings.japaneseReading===true);
  assert.deepEqual(counts(),initial.map(count=>count+1));await p.fireInterval(15000);assert.deepEqual(counts(),initial.map(count=>count+1));
 }finally{p.close();}
});

test("performance: shuffle warms the exact next occurrence and lyrics before a manual Next",async()=>{
 let draws=0;const p=await player({bridge:false,deferSpeculative:true,random:()=>{draws++;return .99;}});try{
  p.value.setShuffle(true);await until(()=>p.value.settings.shuffle===true);
  const tracks=[song(1),song(2),song(3),song(4)];p.value.play(tracks[0],tracks);await until(()=>p.value.status==="playing"&&p.speculative.length>0);await tick();
  assert.equal(p.speculative[0].track.id,song(4).id);assert.equal(p.lyricPrefetches.at(-1)?.track.id,song(4).id);
  const prepared=p.value.queue.find(entry=>entry.track.id===p.speculative[0].track.id)!.entryId,before=draws;
  p.value.next();await until(()=>p.value.status==="playing"&&p.value.currentEntryId===prepared);
  assert.equal(p.value.track?.id,song(4).id);assert.ok(draws>=before);assert.equal(p.speculative[0].signal.aborted,true);
 }finally{p.close();}
});

test("performance: repeat-all warms its manual anchor and preserves the same repeated occurrence",async()=>{
 const p=await player({bridge:false,deferSpeculative:true});try{
  p.value.setRepeat("all");await until(()=>p.value.settings.repeat==="all");
  p.value.play(song(1),[song(1),song(2)]);p.value.addQueue(song(3));await until(()=>p.value.status==="playing"&&p.speculative.some(item=>item.track.id===song(3).id));
  p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===song(3).id);
  await until(()=>p.speculative.some(item=>item.track.id===song(1).id));await tick();
  assert.equal(p.lyricPrefetches.at(-1)?.track.id,song(1).id);p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===song(1).id);
 }finally{p.close();}
});

test("performance: hiding a playing queue cancels speculative work and preserves completed Saved audio",async()=>{
 const p=await player({bridge:false,deferSpeculative:true});try{
  const saved=song(8),blob=new Blob(["completed automatic Saved audio"],{type:"audio/mpeg"});
  p.saved.set("audio:"+saved.id,{track:saved,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:false});
  p.value.play(song(1),[song(1),song(2),song(3)]);await until(()=>p.value.status==="playing"&&p.speculative.length===2);
  const audible=p.media.src,work=[...p.speculative];await p.visibility(true);
  assert.ok(work.every(item=>item.signal.aborted));assert.equal(p.media.src,audible);assert.equal(p.media.paused,false);assert.equal(p.value.status,"playing");
  assert.equal(p.saved.has("audio:"+saved.id),true);assert.equal((p.saved.get("audio:"+saved.id) as {blob:Blob}).blob,blob);
  assert.ok(p.lyricPrefetches.every(item=>item.signal.aborted));
 }finally{p.close();}
});

for(const connection of [{effectiveType:"2g"},{effectiveType:"3g"},{effectiveType:"4g",saveData:true}])test("performance: constrained connection suppresses speculative acquisition "+JSON.stringify(connection),async()=>{
 const p=await player({bridge:false,connection});try{
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing");await tick();
  assert.equal(p.speculative.length,0);assert.equal(p.lyricPrefetches.length,0);assert.equal(p.media.src,song(1).readyPlayback?.url);
 }finally{p.close();}
});

for(const preferences of [{japaneseReading:false,lyricReading:false},{japaneseReading:true,lyricReading:false},{japaneseReading:false,lyricReading:true}])test("performance: reserved-next reading warmup receives current preferences "+JSON.stringify(preferences),async()=>{
 const p=await player({bridge:false,random:()=>.99,remoteSettings:preferences});try{
  p.value.setShuffle(true);await until(()=>p.value.settings.shuffle===true);
  p.value.play(song(1),[song(1),song(2),song(3)]);await until(()=>p.value.status==="playing"&&p.preferredWarmups.length>0);
  const warmed=p.preferredWarmups.at(-1)!;
  assert.equal(warmed.track.id,song(3).id);assert.equal(warmed.accountId,accountId);
  assert.equal(warmed.preferences.japaneseReading,preferences.japaneseReading);assert.equal(warmed.preferences.lyricReading,preferences.lyricReading);
  assert.equal(warmed.signal.aborted,false);assert.equal(p.value.track?.id,song(1).id);
 }finally{p.close();}
});

test("performance: disabling reading preferences cancels obsolete warmup for the same reserved song",async()=>{
 const p=await player({bridge:false,remoteSettings:{japaneseReading:true,lyricReading:true}});try{
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing"&&p.preferredWarmups.length>0);
  const previous=p.preferredWarmups.at(-1)!,audible=p.media.src;
  await p.actions.updateSettings({japaneseReading:false,lyricReading:false});await until(()=>p.preferredWarmups.at(-1)!==previous);
  const next=p.preferredWarmups.at(-1)!;assert.equal(previous.signal.aborted,true);assert.equal(next.track.id,previous.track.id);
  assert.equal(next.preferences.japaneseReading,false);assert.equal(next.preferences.lyricReading,false);assert.equal(next.accountId,accountId);
  assert.equal(p.media.src,audible);assert.equal(p.media.paused,false);assert.equal(p.value.status,"playing");
 }finally{p.close();}
});

test("performance: remembered-device reads overlap bootstrap without publishing unverified state",async()=>{
 let observed=false;
 const p=await player({beforeBootstrap:async({getState,deviceReads})=>{
  await until(()=>deviceReads.some(read=>read.owner===accountId&&read.key==="aliases"));
  for(const key of ["aliases","personalization-clear-marker","favorite-draft","liked","preference-draft","settings","personalization-evidence","smart-parked-picks"])
    assert.ok(deviceReads.some(read=>read.owner===accountId&&read.key===key),key);
  assert.equal(getState().account,null);assert.equal(getState().booting,true);assert.equal(getState().liked.size,0);observed=true;
 }});try{assert.ok(observed);assert.equal(p.value.account?.id,accountId);assert.equal(p.value.booting,false);}finally{p.close();}
});

test("performance: optional device evidence and parked choices cannot gate usable startup",async()=>{
 const p=await player({deferOptionalDeviceReads:true});try{
  assert.equal(p.value.booting,false);assert.equal(p.value.account?.id,accountId);
  assert.deepEqual(p.optionalReadWaiters.map(read=>read.key).sort(),["personalization-evidence","smart-parked-picks"]);
  p.actions.play(song(1));await until(()=>p.value.status==="playing");assert.equal(p.value.track?.id,song(1).id);
  for(const read of p.optionalReadWaiters)read.resolve(undefined);await tick();assert.equal(p.value.status,"playing");
 }finally{p.close();}
});

test("performance: remembered account data never publishes into a different verified account",async()=>{
 const next="90000000-0000-4000-8000-000000000002",reference=musicTrack({id:"deezer:55",title:"Remembered reference",artists:["Fixture"],reference:{provider:"deezer",id:"55"}});
 const p=await player({rememberedAccountId:accountId,verifiedAccountId:next,remoteSettings:{japaneseReading:false},deferOptionalDeviceReads:true,deviceData:{
  aliases:{"deezer::55":song(55).id},settings:{audioQuality:"data-saver",japaneseReading:true},liked:[song(6).id],
 },beforeBootstrap:async({deviceReads,getState})=>{await until(()=>deviceReads.some(read=>read.owner===accountId&&read.key==="settings"));assert.equal(getState().account,null);}});try{
  await until(()=>p.preferenceDraft?.pending===false);
  assert.equal(p.value.account?.id,next);assert.equal(p.value.effectiveId(reference),reference.id);assert.equal(p.value.liked.has(song(6).id),false);
  assert.notEqual(p.value.settings.audioQuality,"data-saver");assert.notEqual(p.value.settings.japaneseReading,true);
  for(const read of p.optionalReadWaiters)read.resolve(read.owner===accountId&&read.key==="smart-parked-picks"?[{entryId:"foreign",priority:"manual",track:song(7)}]:undefined);
  await tick();await tick();assert.equal(p.value.parkedPicks.length,0);assert.equal(p.value.account?.id,next);
 }finally{p.close();}
});
test("verified boot opens the app without waiting for a pending taste refresh or profile analytics",async()=>{
 const p=await player({deferInitialTaste:true});try{
  assert.equal(p.value.booting,false);assert.equal(p.value.account?.id,accountId);
  assert.equal(p.requests.includes("/api/v2/bootstrap"),true);assert.equal(p.requests.includes("/api/v2/profile"),false);
  assert.equal(p.requests.includes("/api/v2/library/state"),true);
  p.resolveTaste({feedback:[],tasteEvidence:[],historyClearedAt:null});await tick();
 }finally{p.close();}
});

test("a slow destination lookup leaves the currently audible recording attached until handoff",async()=>{
 const p=await player({deferResolve:true,bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const previous=p.media.src;
  p.value.play({...song(2),readyPlayback:undefined});await until(()=>p.resolvers.length===1);
  assert.equal(p.media.src,previous);assert.equal(p.media.paused,false);assert.equal(p.value.track?.id,song().id);
  p.resolve(0,song(2));await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
  assert.equal(p.media.src,song(2).readyPlayback!.url);
 }finally{p.close();}
});

test("pausing during destination preparation cancels handoff and retains the old song selection",async()=>{
 const p=await player({deferResolve:true,bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const previous=p.media.src;
  p.value.play({...song(2),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.value.pause();
  assert.equal(p.resolvers[0].signal.aborted,true);p.resolve(0,song(2));await tick();await tick();
  assert.equal(p.value.track?.id,song().id);assert.equal(p.value.status,"paused");assert.equal(p.media.src,previous);
 }finally{p.close();}
});

test("canceling a slow Next handoff preserves the current listening event across pause and resume",async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false,deferResolve:true});try{
  p.value.play(song(),[song(),{...song(2),readyPlayback:undefined}]);await until(()=>p.value.status==="playing");
  p.advance(1000);p.value.next();await until(()=>p.resolvers.length===1);p.value.pause();await tick();
  assert.equal(p.resolvers[0].signal.aborted,true);p.resolve(0,song(2));await tick();await tick();
  p.value.togglePlay();await until(()=>p.value.status==="playing");p.advance(2000);p.value.pause();await tick();
  const current=p.delivered.filter(chunk=>chunk.recordingId===song().id);
  assert.equal(current.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),3000);
  assert.equal(new Set(current.map(chunk=>chunk.eventId)).size,1);assert.equal(current.some(chunk=>chunk.finished||chunk.skipped),false);
  assert.equal(p.value.track?.id,song().id);
 }finally{p.close();}
});

test("a native media pause cancels a pending handoff and preserves its listening event",async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false,deferResolve:true});try{
  p.value.play(song(),[song(),{...song(2),readyPlayback:undefined}]);await until(()=>p.value.status==="playing");
  const previous=p.media.src;p.advance(1000);p.value.next();await until(()=>p.resolvers.length===1);
  p.media.pause();await until(()=>p.value.status==="paused");
  assert.equal(p.resolvers[0].signal.aborted,true);p.resolve(0,song(2));await tick();await tick();
  assert.equal(p.value.track?.id,song().id);assert.equal(p.media.src,previous);assert.equal(p.media.paused,true);
  p.value.togglePlay();await until(()=>p.value.status==="playing");p.advance(2000);p.value.pause();await tick();
  const current=p.delivered.filter(chunk=>chunk.recordingId===song().id);
  assert.equal(current.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),3000);
  assert.equal(new Set(current.map(chunk=>chunk.eventId)).size,1);assert.equal(current.some(chunk=>chunk.finished||chunk.skipped),false);
 }finally{p.close();}
});

test("a native media pause wins over pending automatic queue suggestions",async()=>{
 const p=await player({bridge:false,autoplay:true,deferSmartQueue:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);
  const previous=p.media.src;p.value.next();p.media.pause();await until(()=>p.value.status==="paused");
  p.resolveSmart([song(2)],0);await tick();await tick();
  assert.equal(p.value.track?.id,song().id);assert.equal(p.media.src,previous);assert.equal(p.media.paused,true);
  assert.equal(p.smartRequests.length,1);
 }finally{p.close();}
});

for(const outcome of ["success","failure"] as const)test(`a slow Next ${outcome} credits the old recording until its audible source stops`,async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false,deferResolve:true});try{
  p.value.play(song(),[song(),{...song(2),readyPlayback:undefined}]);await until(()=>p.value.status==="playing");
  p.advance(1000);p.value.next();await until(()=>p.resolvers.length===1);assert.equal(p.value.status,"playing");assert.equal(p.media.paused,false);
  p.advance(2000);
  if(outcome==="success"){
   p.resolve(0,song(2));await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
  }else{
   p.rejectResolve(0);await until(()=>p.value.notice!==null);assert.equal(p.value.track?.id,song().id);assert.equal(p.value.status,"playing");p.advance(1000);
  }
  p.value.pause();await tick();const current=p.delivered.filter(chunk=>chunk.recordingId===song().id);
  assert.equal(current.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),outcome==="success"?3000:4000);
  assert.equal(current.filter(chunk=>chunk.finished).length,outcome==="success"?1:0);
  assert.equal(current.filter(chunk=>chunk.skipped).length,outcome==="success"?1:0);
 }finally{p.close();}
});

test("Next keeps accounting for audible playback while it waits for automatic queue suggestions",async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false,autoplay:true,deferSmartQueue:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);
  p.advance(1000);p.value.next();await tick();assert.equal(p.value.status,"playing");assert.equal(p.media.paused,false);
  p.advance(2000);p.resolveSmart([song(2)],0);await until(()=>p.smartRequests.length===2);
  p.advance(1000);p.resolveSmart([song(2)],1);await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
  const current=p.delivered.filter(chunk=>chunk.recordingId===song().id);
  assert.equal(current.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),4000);
  assert.equal(current.filter(chunk=>chunk.finished).length,1);assert.equal(current.filter(chunk=>chunk.skipped).length,1);
 }finally{p.close();}
});

test("natural ending commits its receipt immediately while the next source is still resolving",async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false,deferResolve:true});try{
  p.value.play(song(),[song(),{...song(2),readyPlayback:undefined}]);await until(()=>p.value.status==="playing");
  p.advance(180000);p.media.paused=true;p.media.emit("ended");
  const current=p.delivered.filter(chunk=>chunk.recordingId===song().id);
  assert.equal(current.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),180000);assert.equal(current.filter(chunk=>chunk.completed&&chunk.finished).length,1);
  await until(()=>p.resolvers.length===1);p.resolve(0,song(2));await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
  assert.equal(p.delivered.filter(chunk=>chunk.recordingId===song().id&&chunk.finished).length,1);
 }finally{p.close();}
});

test("seeking after progressive source handoff keeps its chunk reader alive while Play is pending",async()=>{
 const p=await player();let releasePlay:(()=>void)|undefined;
 try{
  p.value.play(song());await until(()=>p.value.status==="playing");const nativePlay=p.media.play.bind(p.media);
  p.media.play=async()=>{await new Promise<void>(resolve=>{releasePlay=resolve;});return nativePlay();};
  p.value.play(song(2));await until(()=>p.value.track?.id===song(2).id&&p.value.status==="buffering"&&!!releasePlay);
  const reader=p.registrations.at(-1)!;p.value.seek(45000);await reader.ensure(225000,new AbortController().signal);
  assert.equal(p.ensured.at(-1)?.id,song(2).id);assert.equal(p.ensured.at(-1)?.offset,225000);assert.equal(p.value.preparingTrack,null);
  releasePlay!();await until(()=>p.value.status==="playing");assert.equal(p.media.currentTime,45);
  const revocations=p.revocations;await p.profile("90000000-0000-4000-8000-000000000002");
  assert.ok(p.revocations>revocations);await assert.rejects(reader.ensure(450000,new AbortController().signal),{name:"AbortError"});
 }finally{releasePlay?.();await tick();p.close();}
});

test("complete soundtrack preparation exposes only verified saved audio and releases its Blob URL",async()=>{
 const p=await player();try{
  const track=song(),blob=new Blob(["verified fixture soundtrack"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sizeBytes:blob.size,sha256:"a".repeat(64),savedAt:Date.now(),requested:false});
  const prepared=await p.value.preparePlaybackAudio(track,new AbortController().signal,{complete:true});
  assert.equal(prepared.progressive,false);assert.equal(prepared.url.startsWith("blob:"),true);assert.equal(p.registrations.length,0);
  prepared.release();prepared.release();assert.equal(p.revokedUrls.filter(url=>url===prepared.url).length,1);
  await assert.rejects(p.value.preparePlaybackAudio(song(2),new AbortController().signal,{complete:true}),/missing/);
 }finally{p.close();}
});

test("removing a destination during its lookup keeps the current song and cancels that handoff",async()=>{
 const p=await player({deferResolve:true,bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const previous=p.media.src;
  p.value.play({...song(2),readyPlayback:undefined});await until(()=>p.resolvers.length===1);
  const destination=p.value.queue.find(entry=>entry.track.id===song(2).id)!;p.value.removeQueue(destination.entryId);
  p.resolve(0,song(2));await tick();await tick();
  assert.equal(p.value.track?.id,song().id);assert.equal(p.media.src,previous);assert.equal(p.media.paused,false);
  assert.equal(p.value.preparingTrack,null);
 }finally{p.close();}
});

test("paused and offline queue priming preserves reordered download priorities",async()=>{
 const p=await player({bridge:false});try{
  p.value.play(song(),[song(),song(2),song(3)]);await until(()=>p.value.status==="playing");
  p.value.pause();await until(()=>p.value.status==="paused");
  const second=p.value.queue.find(entry=>entry.track.id===song(2).id)!,third=p.value.queue.find(entry=>entry.track.id===song(3).id)!;
  p.value.reorderQueue(third.entryId,second.entryId);await tick();await tick();
  assert.deepEqual(p.priorities.at(-1),{recordingIds:[song(3).id,song(2).id],currentId:song().id});
  await p.connection(false);
  assert.deepEqual(p.priorities.at(-1),{recordingIds:[song(3).id,song(2).id],currentId:song().id});
 }finally{p.close();}
});

for(const finish of ["unmount","remote session"] as const)test(`prepared queue audio has one owner and releases every Blob after ${finish}`,async()=>{
 const p=await player({bridge:false});try{
  const track=song(2),blob=new Blob(["verified handoff audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sizeBytes:blob.size,sha256:"a".repeat(64),savedAt:Date.now(),requested:true});
  p.value.play(song());await until(()=>p.value.status==="playing");p.value.play(track);
  await until(()=>p.value.track?.id===track.id&&p.value.status==="playing");assert.ok(p.objectUrls.length>0);
  if(finish==="remote session"){
   const restore=p.saved.get("restore-session") as (state:ListeningSession)=>void;
   restore({queue:[],currentEntryId:null,positionMs:0,sleepUntil:null});await tick();assert.equal(p.value.status,"idle");
  }else p.close();
  for(const url of p.objectUrls)assert.equal(p.revokedUrls.filter(value=>value===url).length,1,`Prepared URL ${url} must be released once.`);
 }finally{p.close();}
});

test("startup error event and original Play rejection share one surviving fallback transport",async()=>{
 const p=await player({startupRace:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");await tick();
  assert.equal(p.media.src,"https://sakura.example"+song().readyPlayback!.fallbackUrl);
  assert.equal(p.media.loads.filter(url=>url.includes("/api/v2/recordings/")).length,1);
  assert.equal(p.value.error,null);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

test("a queued error from the rejected source cannot stop the replacement media transport",async()=>{
 const p=await player({startupPromiseFailure:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");
  const fallback=p.media.src;assert.ok(fallback.includes("/api/v2/recordings/"));assert.equal(p.media.error,null);
  // WebKit checkpoints promise callbacks between native event listeners. The
  // original rejection can load the fallback before its queued error arrives.
  p.media.emit("error");await tick();
  assert.equal(p.value.status,"playing");assert.equal(p.value.error,null);assert.equal(p.media.src,fallback);
  assert.equal(p.media.loads.filter(url=>url===fallback).length,1);
 }finally{p.close();}
});

test("progressive startup waits for its first verified chunk without a media deadline or full-file wait",async()=>{
 const p=await player({deferFirstChunk:true});try{
  p.value.play(song());await until(()=>p.chunkWaiters.length===1);
  assert.equal(p.value.status,"buffering");assert.equal(p.media.src,"");assert.equal(p.value.error,null);
  assert.equal(await p.fireTimer(12000),false);assert.equal(p.entries[song().id].status,"downloading");
  p.chunkWaiters[0].resolve();await until(()=>p.value.status==="playing");
  assert.equal(p.entries[song().id].status,"downloading");assert.equal(p.ensured[0].offset,0);
 }finally{p.close();}
});

test("a restored partial asset starts playback from saved chunks without a new catalog lookup",async()=>{
 const p=await player({deferResolve:true});try{
  const track=song(),ready=track.readyPlayback!;
  p.partials.set(track.id,{fingerprint:{assetId:ready.assetId,sizeBytes:ready.sizeBytes,sha256:ready.sha256!},blob:new Blob([new Uint8Array(4096)],{type:"audio/mpeg"}),cachedSeconds:8});
  p.value.play({...track,readyPlayback:undefined});await until(()=>p.value.status==="playing");
  assert.equal(p.resolvers.length,0);assert.equal(p.requests.includes("/api/v2/recordings/resolve"),false);
  assert.equal(p.registrations[0].track.id,track.id);assert.equal(p.ensured[0].offset,0);assert.equal(p.value.error,null);
 }finally{p.close();}
});

test("a fallback Play promise's transient network rejection recovers without an error event",async()=>{
 const p=await player({rejectFallbackOnce:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=12.5;
  p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.equal(p.value.error,null);assert.equal(p.value.positionMs,12500);assert.deepEqual(p.prepares,[]);
  assert.equal(await p.fireTimer(750),true);await until(()=>p.value.status==="playing");await tick();
  assert.equal(p.media.currentTime,12.5);assert.equal(p.value.error,null);
 }finally{p.close();}
});

test("pausing before the first chunk arrives cancels media startup and preserves an explicit download",async()=>{
 const p=await player({deferFirstChunk:true});try{
  p.value.play(song());await until(()=>p.chunkWaiters.length===1);
  p.value.requestDownload(song());await until(()=>p.entries[song().id].requested);
  p.value.pause();await tick();p.chunkWaiters[0].resolve();await tick();
  assert.equal(p.chunkWaiters[0].signal?.aborted,true);assert.equal(p.value.status,"paused");
  assert.equal(p.media.src,"");assert.equal(p.value.error,null);assert.equal(p.entries[song().id].requested,true);
 }finally{p.close();}
});

test("smart queue appends suggestions without interrupting current music or removing manual picks",async()=>{
 const p=await player({smartTracks:[song(2),song(3),song(4)]});try{
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing");p.value.addQueue(song(3));await tick();const current=p.value.currentEntryId,manual=p.value.queue.find(entry=>entry.track.id===song(3).id)!;
  await p.value.smartQueue({append:true});await tick();assert.equal(p.value.currentEntryId,current);assert.equal(p.value.queue.find(entry=>entry.entryId===manual.entryId)?.priority,"manual");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(1).id,song(3).id,song(2).id,song(4).id]);assert.equal(p.value.smartQueueBusy,false);
 }finally{p.close();}
});
test("starting a soundtrack plays its first song and retains the manually chosen next song",async()=>{
 const p=await player({smartTracks:[song(4),song(3),song(5)]});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing");p.value.addQueue(song(3));await tick();const manual=p.value.queue.find(entry=>entry.track.id===song(3).id)!;
  await p.value.smartQueue();await until(()=>p.value.track?.id===song(4).id&&p.value.status==="playing");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(4).id,song(3).id,song(5).id]);assert.equal(p.value.queue[1].entryId,manual.entryId);
 }finally{p.close();}
});
test("a delayed smart queue cannot replace a newer listening choice",async()=>{
 const p=await player({deferSmartQueue:true});try{
  const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);p.value.play(song(2));await until(()=>p.value.status==="playing");p.resolveSmart([song(4)]);await generated;await tick();assert.equal(p.value.track?.id,song(2).id);assert.equal(p.value.queue.some(entry=>entry.track.id===song(4).id),false);assert.equal(p.value.smartQueueBusy,false);
 }finally{p.close();}
});
test("offline soundtracks use only complete verified requested audio on this account",async()=>{
 const p=await player({offline:true});try{
  const blob=new Blob(["verified soundtrack fixture"],{type:"audio/mpeg"});for(const index of [1,2,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:index===3?blob.size+1:blob.size,savedAt:Date.now(),requested:true});}
  await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.ok(p.media.src.startsWith("blob:"));assert.equal(p.value.queue.length,2);assert.equal(p.value.queue.some(entry=>entry.track.id===song(3).id),false);assert.equal(p.requests.some(path=>path==="/api/v2/smart-queue"),false);
 }finally{p.close();}
});
test("download soundtracks keep unsaved manual picks for later and never stream a removed download",async()=>{
 const p=await player({smartTracks:[song(1),song(2),song(3)]});try{
  const blob=new Blob(["verified offline queue fixture"],{type:"audio/mpeg"});for(const index of [1,2]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  p.value.play(song(4));await until(()=>p.value.status==="playing");p.value.addQueue(song(3));await tick();await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing"&&p.value.track?.id===song(1).id);await tick();
  assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(1).id,song(2).id]);assert.ok(p.value.queue.every(entry=>entry.localOnly));assert.equal(p.value.parkedPicks[0].track.id,song(3).id);assert.ok(Array.isArray(p.saved.get("smart-parked-picks")));
  await p.value.removeDownload(song(2).id);p.value.next();await until(()=>p.value.status==="error");assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);assert.match(p.value.error||"",/no longer saved/);
  p.value.restoreParkedPicks();await tick();assert.equal(p.value.parkedPicks.length,0);assert.equal(p.value.queue.find(entry=>entry.track.id===song(3).id)?.priority,"manual");
 }finally{p.close();}
});
test("reconnecting reconciles another device’s partial history clear before reusing cached taste",async()=>{
 const p=await player();try{
  p.saved.set("personalization-evidence",{history:[{recordingId:song(1).id,audibleMs:300000,playCount:2,completedCount:1,skippedCount:0}],feedback:[]});
  const cutoff="2026-11-08T00:00:00Z",periodStart="2026-11-01T00:00:00Z";p.setTaste({feedback:[],tasteEvidence:[],historyClearedAt:cutoff,historyDeletion:{periodStart,clearedAt:cutoff}});await p.connection(true);await until(()=>p.historyClears.length>0);await tick();
  assert.equal(p.historyClears[0].accountId,accountId);assert.equal(p.historyClears[0].period,"week");assert.equal(p.historyClears[0].cutoff,Date.parse(cutoff));assert.equal((p.saved.get("personalization-evidence") as {history:unknown[]}).history.length,0);assert.equal(p.saved.get("personalization-clear-marker"),cutoff);
 }finally{p.close();}
});
test("Retry song refreshes a failed ready source and its cached resolution while keeping the position",async()=>{
 const p=await player({bridge:false,deferResolve:true});try{
  const track=song();p.value.play(track);await until(()=>p.value.status==="playing");assert.equal(p.resolvers.length,0);p.media.currentTime=37.25;p.media.networkFailure(3);await tick();p.media.networkFailure(3);await until(()=>p.value.status==="error");
  p.value.togglePlay();await until(()=>p.resolvers.length===1);const fresh={...track,readyPlayback:{...track.readyPlayback!,url:track.readyPlayback!.url.replace("/v123/","/v124/")}};p.resolve(0,fresh);await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.src,fresh.readyPlayback.url);assert.equal(p.media.currentTime,37.25);assert.equal(p.requests.filter(path=>path.includes("recordings/resolve")).length,1);
 }finally{p.close();}
});

test("failed download source refresh reaches the server through the provider's resolver callback",async()=>{
 const p=await player({deferResolve:true});try{
  const track=song();p.value.requestDownload(track);await until(()=>p.downloadResolvers.length===1);const waiting=p.downloadResolvers[0](track,new AbortController().signal,{refresh:true});await until(()=>p.resolvers.length===1);const fresh={...track,readyPlayback:{...track.readyPlayback!,url:track.readyPlayback!.url.replace("/v123/","/v125/")}};p.resolve(0,fresh);assert.equal((await waiting).url,fresh.readyPlayback.url);
 }finally{p.close();}
});

test("an initial transient source lookup automatically retries the explicit play request before media attaches",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.value.seek(23500);p.rejectResolve();await until(()=>p.value.status==="buffering");
  assert.equal(p.media.src,"");assert.equal(p.value.error,null);assert.equal(p.value.positionMs,23500);assert.deepEqual(p.enqueues,[]);
  assert.equal(await p.fireTimer(750),true);await until(()=>p.resolvers.length===2);p.resolve();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,23.5);assert.equal(p.registrations.length,1);
 }finally{p.close();}
});

test("initial source lookup retries have a finite budget",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);
  for(const [attempt,delay]of [750,1500,3000].entries()){
   p.rejectResolve();await until(()=>p.value.status==="buffering");assert.equal(p.value.error,null);assert.equal(await p.fireTimer(delay),true);await until(()=>p.resolvers.length===attempt+2);
  }
  p.rejectResolve();await until(()=>p.value.status==="error");assert.equal(await p.fireTimer(6000),false);assert.equal(p.resolvers.length,4);assert.deepEqual(p.enqueues,[]);
 }finally{p.close();}
});

test("an interrupted initial lookup waits offline and resumes the existing play request on reconnect",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);await p.connection(false);p.rejectResolve();await until(()=>p.value.status==="buffering");assert.equal(p.value.error,null);assert.equal(await p.fireTimer(750),false);
  await p.connection(true);assert.equal(await p.fireTimer(750),true);await until(()=>p.resolvers.length===2);p.resolve();await until(()=>p.value.status==="playing");assert.equal(p.registrations.length,1);
 }finally{p.close();}
});

for(const kind of ["session","version","missing","storage","validation"] satisfies FailureKind[])test(`an initial ${kind} source failure does not retry automatically`,async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.rejectResolve(0,new UserFacingError({kind,title:"Terminal fixture",message:"This step requires user action.",action:"Try again"}));await until(()=>p.value.status==="error");assert.equal(await p.fireTimer(750),false);assert.equal(p.resolvers.length,1);assert.deepEqual(p.enqueues,[]);
 }finally{p.close();}
});

for(const name of ["AbortError","NotAllowedError"])test(`an initial ${name} does not restart playback automatically`,async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.rejectResolve(0,new DOMException("Playback cannot continue",name));await until(()=>p.value.status==="error");assert.equal(await p.fireTimer(750),false);assert.deepEqual(p.enqueues,[]);
 }finally{p.close();}
});

test("pausing after an initial lookup failure cancels its pending automatic retry",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.rejectResolve();await until(()=>p.value.status==="buffering");p.value.pause();await tick();assert.equal(await p.fireTimer(750),false);assert.equal(p.value.status,"paused");assert.equal(p.resolvers.length,1);
 }finally{p.close();}
});

test("repeated no-progress media events preserve the watchdog deadline until playback advances",async()=>{
 const p=await player();try{
  p.value.play(song());await until(()=>p.value.status==="playing");const original=p.timerFor(12000);assert.ok(original);
  for(let repeat=0;repeat<4;repeat++)for(const event of ["waiting","stalled","timeupdate","playing"]){p.media.emit(event);await tick();assert.equal(p.timerFor(12000),original);}
  p.media.currentTime=5;p.media.emit("timeupdate");await tick();const advanced=p.timerFor(12000);assert.ok(advanced);assert.notEqual(advanced,original);
  for(const event of ["waiting","stalled","timeupdate"]){p.media.emit(event);await tick();assert.equal(p.timerFor(12000),advanced);}
  assert.equal(await p.fireTimer(12000),true);await tick();assert.match(p.media.src,/\/api\/v2\/recordings\//);assert.equal(p.media.currentTime,5);
  p.media.emit("timeupdate");await tick();const fallback=p.timerFor(12000);assert.ok(fallback);for(const event of ["waiting","stalled","timeupdate"]){p.media.emit(event);await tick();assert.equal(p.timerFor(12000),fallback);}
  assert.equal(await p.fireTimer(12000),true);await until(()=>p.value.status==="buffering"&&p.media.src==="");assert.equal(p.value.error,null);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

for(const code of [2,4])test(`a temporary ${code===2?"network":"progressive source"} failure refreshes playback automatically and preserves the ongoing download and position`,async()=>{
 const p=await player();try{
  const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(track);await until(()=>p.entries[track.id].requested);p.media.currentTime=61.25;
  p.media.networkFailure(code);await tick();p.media.networkFailure(code);await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.equal(p.value.error,null);assert.equal(p.value.positionMs,61250);assert.deepEqual(p.prepares,[]);assert.equal(p.entries[track.id].requested,true);
  assert.equal(await p.fireTimer(750),true);await until(()=>p.value.status==="playing");await tick();
  assert.equal(p.media.currentTime,61.25);assert.equal(p.registrations.length,2);assert.equal(p.requests.filter(path=>path.includes("recordings/resolve")).length,1);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

test("a stalled fallback reopens playback without downgrading its recovering automatic download",async()=>{
 const p=await player();try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=29.2;p.media.emit("waiting");await tick();
  assert.equal(await p.fireTimer(12000),true);await tick();p.media.emit("waiting");await tick();
  assert.equal(await p.fireTimer(12000),true);await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.deepEqual(p.prepares,[]);assert.equal(p.value.error,null);assert.equal(await p.fireTimer(750),true);await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,29.2);
 }finally{p.close();}
});

test("network recovery waits for the connection and keeps a seek made while waiting",async()=>{
 const p=await player();try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=37.5;await p.connection(false);p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.equal(await p.fireTimer(750),false);assert.equal(p.value.error,null);p.value.seek(72500);await p.connection(true);assert.equal(await p.fireTimer(750),true);await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,72.5);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

test("a transient source refresh failure keeps recovering from the saved position",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=48.5;p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.equal(await p.fireTimer(750),true);await until(()=>p.resolvers.length===1);p.rejectResolve();await until(()=>p.value.status==="buffering");assert.equal(p.value.error,null);assert.equal(p.value.positionMs,48500);assert.deepEqual(p.prepares,[]);
  assert.equal(await p.fireTimer(1500),true);await until(()=>p.resolvers.length===2);p.resolve();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,48.5);
 }finally{p.close();}
});

test("pausing while an automatic source refresh is pending fences its late completion",async()=>{
 const p=await player({deferResolve:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");
  assert.equal(await p.fireTimer(750),true);await until(()=>p.resolvers.length===1);p.value.pause();assert.equal(p.resolvers[0].signal.aborted,true);p.resolve();await tick();assert.equal(p.value.status,"paused");assert.equal(p.media.src,"");assert.equal(p.registrations.length,1);
 }finally{p.close();}
});

test("successful playback progress restores the retry budget for a later unrelated interruption",async()=>{
 const p=await player();try{
  p.value.play(song());await until(()=>p.value.status==="playing");
  for(let attempt=0;attempt<4;attempt++){
   p.media.currentTime+=6;p.media.emit("timeupdate");p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");assert.equal(await p.fireTimer(750),true);await until(()=>p.value.status==="playing");await tick();
  }
  assert.equal(p.media.currentTime,24);assert.equal(p.value.error,null);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

for(const action of ["pause","next","account","logout"] as const)test(`${action} cancels pending network playback recovery`,async()=>{
 const p=await player();try{
  p.value.play(song(),[song(),song(2)]);await until(()=>p.value.status==="playing");p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");
  if(action==="pause")p.value.pause();else if(action==="next")p.value.next();else if(action==="account")await p.profile("90000000-0000-4000-8000-000000000002");else await p.value.logout();
  await tick();assert.equal(await p.fireTimer(750),false);assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
  if(action==="next")await until(()=>p.value.status==="playing"&&p.value.track?.id===song(2).id);else assert.ok(["paused","idle"].includes(p.value.status));
 }finally{p.close();}
});

test("persistent media network failures exhaust a finite recovery budget while preserving an explicit download",async()=>{
 const p=await player();try{
  const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(track);await until(()=>p.entries[track.id].requested);p.media.currentTime=14.2;
  for(const delay of [750,1500,3000]){
   p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="buffering"&&p.media.src==="");assert.equal(p.value.error,null);assert.equal(await p.fireTimer(delay),true);await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,14.2);
  }
  p.media.networkFailure();await tick();p.media.networkFailure();await until(()=>p.value.status==="error");assert.equal(await p.fireTimer(6000),false);assert.equal(p.registrations.length,4);assert.equal(p.value.positionMs,14200);assert.equal(p.entries[track.id].requested,true);assert.deepEqual(p.prepares,[]);
 }finally{p.close();}
});

test("terminal media failures stop automatic full-file work but preserve explicit downloads",async()=>{
 const p=await player();try{
  const track=song();p.value.play(track);await until(()=>p.value.status==="playing");
  assert.equal(p.enqueues.at(-1)?.requested,false);
  p.media.networkFailure(3); // The first error changes to the same-asset gateway.
  await tick();p.media.networkFailure(3);
  await until(()=>p.value.status==="error");
  assert.deepEqual(p.prepares,[track.id]);
  assert.ok(p.revocations>1,"The failed progressive capability must be revoked.");
  p.value.requestDownload(track);await until(()=>p.entries[track.id].requested);
  p.value.play(track);await until(()=>p.value.status==="playing");p.media.networkFailure(3);await tick();p.media.networkFailure(3);await until(()=>p.value.status==="error");
  assert.deepEqual(p.prepares,[track.id],"A user download must continue after playback stops.");
 }finally{p.close();}
});

test("a source that cannot start relinquishes automatic transfer work",async()=>{
 const p=await player({rejectPlay:true});try{const track=song();p.value.play(track);await until(()=>p.value.status==="error");assert.deepEqual(p.prepares,[track.id]);assert.ok(p.revocations>1);}finally{p.close();}
});

test("pausing during bridge registration revokes the pending grant without starting transfers",async()=>{
 const p=await player({deferRegistration:true});try{const before=p.revocations;p.value.play(song());await until(()=>p.registrationPending);p.value.pause();p.register("https://sakura.example/_sakura/audio/old");await tick();assert.equal(p.revocations,before+1);assert.equal(p.value.status,"paused");assert.equal(p.media.src,"");assert.deepEqual(p.enqueues,[]);}finally{p.close();}
});

test("progressive pause and resume keep the saved position and do not fetch another recording",async()=>{
 const p=await player();try{const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.media.currentTime=34.5;const address=p.media.src,loads=p.media.loads.length;p.value.pause();assert.equal(p.media.src,address);assert.equal(p.value.positionMs,34500);p.value.togglePlay();assert.equal(p.media.loads.length,loads);await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,34.5);assert.ok(p.enqueues.every(entry=>entry.id===track.id));assert.equal(p.requests.filter(path=>path.includes("recordings/resolve")).length,0);}finally{p.close();}
});

test("fallback failure before metadata preserves the position for another play attempt",async()=>{
 const p=await player({failFallbackBeforeMetadata:true});try{p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=42.4;p.media.networkFailure(3);await until(()=>p.value.status==="error");assert.equal(p.value.positionMs,42400);p.value.togglePlay();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,42.4);}finally{p.close();}
});

for(const phase of ["resolve","bridge"] as const)test(`seeking while ${phase} is pending applies the latest position when media is ready`,async()=>{
 const p=await player({deferResolve:phase==="resolve",deferRegistration:phase==="bridge"});try{const track={...song(),readyPlayback:phase==="resolve"?undefined:song().readyPlayback};p.value.play(track);await until(()=>phase==="resolve"?p.resolvers.length===1:p.registrationPending);p.value.seek(72500);if(phase==="resolve")p.resolve();else p.register("https://sakura.example/_sakura/audio/fixture");await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,72.5);assert.equal(p.value.positionMs,72500);}finally{p.close();}
});

test("ordinary playback retains a seek made before metadata through pause and resume",async()=>{
 const p=await player({bridge:false,deferMetadata:true});try{p.value.play(song());await until(()=>p.value.status==="playing");p.value.seek(72500);p.value.pause();await tick();p.value.togglePlay();await until(()=>p.value.status==="playing");p.media.metadata();await tick();assert.equal(p.media.currentTime,72.5);}finally{p.close();}
});

test("switching from a downloaded Blob to streaming releases the old media URL",async()=>{
 const p=await player();try{const track=song(),blob=new Blob(["verified local fixture"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");assert.ok(p.media.src.startsWith("blob:"));assert.equal(p.registrations.length,0);const old=p.media.src;p.value.play(song(2));await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");assert.ok(p.revokedUrls.includes(old));assert.equal(p.saved.has("audio:"+track.id),true);}finally{p.close();}
});

test("complete downloaded audio plays offline without source resolution or progressive transfer",async()=>{
 const p=await player({offline:true});try{const track=song(),blob=new Blob(["verified offline fixture"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");assert.ok(p.media.src.startsWith("blob:"));assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);assert.equal(p.registrations.length,0);assert.equal(p.enqueues.length,0);}finally{p.close();}
});

test("resuming a restored download offline starts a valid listening event at the saved position",async()=>{
 const p=await player({offline:true,recordListening:true,clock:true});try{
  const track=song(),blob=new Blob(["verified restored audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  const restore=p.saved.get("restore-session") as (state:ListeningSession)=>void;
  restore({queue:[{entryId:"restored-entry",track,priority:"manual",context:"downloads"}],currentEntryId:"restored-entry",positionMs:30000,sleepUntil:null});await until(()=>p.value.status==="paused");
  p.value.togglePlay();await until(()=>p.value.status==="playing");p.advance(2000);p.value.pause();await tick();
  const played=p.delivered.at(-1)!;assert.match(String(played.eventId),/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);assert.equal(played.sequence,0);assert.equal(played.positionMs,32000);assert.equal(played.msPlayed,2000);assert.equal(played.context,"downloads");
 }finally{p.close();}
});

test("continuous offline audio checkpoints at five seconds and flushes the final time on freeze",async()=>{
 const p=await player({offline:true,recordListening:true,clock:true});try{
  const track=song(),blob=new Blob(["verified checkpoint audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  p.value.play(track);await until(()=>p.value.status==="playing");
  p.advance(5000);assert.equal(await p.fireInterval(5000),1);assert.equal(p.delivered[0]?.msPlayed,5000);
  p.advance(2000);await p.freeze();
  assert.deepEqual(p.delivered.map(chunk=>[chunk.sequence,chunk.msPlayed]),[[0,5000],[1,2000]]);assert.equal(new Set(p.delivered.map(chunk=>chunk.eventId)).size,1);
 }finally{p.close();}
});

test("a delayed history-clear receipt preserves only the measured audio after its cutoff",async()=>{
 const p=await player({recordListening:true,clock:true});try{
  const start=Date.UTC(2026,10,8,12);p.setWallClock(start);p.value.play(song());await until(()=>p.value.status==="playing");
  p.setWallClock(start+4000);p.advance(4000);
  p.dispatch("sakura-personalization-cleared",{accountId,scope:"history",period:"all",cutoff:new Date(start+1000).toISOString()});await tick();
  p.value.pause();await tick();
  assert.equal(p.delivered.length,1);assert.equal(p.delivered[0].msPlayed,3000);assert.equal(p.delivered[0].sequence,0);
 }finally{p.close();}
});

test("a saved Blob stored under another recording id is never used for playback",async()=>{
 const p=await player();try{const track=song(),wrong=song(2),blob=new Blob(["mis-keyed offline fixture"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track:wrong,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");assert.equal(p.media.src.startsWith("blob:"),false);assert.equal(p.registrations.at(-1)?.track.id,track.id);assert.equal(p.saved.has("audio:"+track.id),true);}finally{p.close();}
});

test("a persisted partial source can start offline and request only its canonical missing chunk",async()=>{
 const p=await player({offline:true});try{const track=song(),ready=track.readyPlayback!;p.partials.set(track.id,{fingerprint:{assetId:ready.assetId,sizeBytes:ready.sizeBytes,sha256:ready.sha256!},blob:new Blob(["prefix"],{type:"audio/mpeg"}),cachedSeconds:22});p.value.play(track);await until(()=>p.value.status==="playing");assert.match(p.media.src,/\/_sakura\/audio\//);assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);await p.registrations.at(-1)!.ensure(524288,new AbortController().signal);assert.deepEqual(p.ensured.map(item=>({id:item.id,offset:item.offset})),[{id:track.id,offset:0},{id:track.id,offset:524288}]);}finally{p.close();}
});

test("offline playback without complete or partial bytes fails without resolver traffic",async()=>{
 const p=await player({offline:true});try{p.value.play(song());await until(()=>p.value.status==="error");assert.match(p.value.error!,/not saved on this device/);assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);assert.equal(p.registrations.length,0);assert.equal(p.enqueues.length,0);}finally{p.close();}
});

test("connection loss and restoration preserve the current playing source and user download",async()=>{
 const p=await player();try{const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(track);await until(()=>p.entries[track.id].requested);const address=p.media.src;p.media.currentTime=31.2;await p.connection(false);assert.equal(p.value.offline,true);assert.equal(p.value.status,"playing");await p.connection(true);assert.equal(p.value.offline,false);assert.equal(p.value.status,"playing");assert.equal(p.media.src,address);assert.equal(p.media.currentTime,31.2);assert.equal(p.entries[track.id].requested,true);}finally{p.close();}
});

test("pausing pending resolution and starting another song rejects late source completion",async()=>{
 const p=await player({deferResolve:true});try{p.value.play({...song(),readyPlayback:undefined});await until(()=>p.resolvers.length===1);p.value.pause();assert.equal(p.resolvers[0].signal.aborted,true);p.value.play(song(2));await until(()=>p.value.status==="playing"&&p.value.track?.id===song(2).id);p.resolve(0);await tick();assert.equal(p.value.track?.id,song(2).id);assert.ok(p.enqueues.every(entry=>entry.id===song(2).id));}finally{p.close();}
});

test("skipping pending bridge registration ignores its late grant and old chunk callback",async()=>{
 const p=await player({deferRegistration:true});try{p.value.play(song());await until(()=>p.registrations.length===1);p.value.play(song(2));await until(()=>p.registrations.length===2);p.register("https://sakura.example/_sakura/audio/new",1);await until(()=>p.value.status==="playing");p.register("https://sakura.example/_sakura/audio/old",0);await tick();assert.equal(p.value.track?.id,song(2).id);assert.ok(p.enqueues.every(entry=>entry.id===song(2).id));await assert.rejects(p.registrations[0].ensure(0,new AbortController().signal),/paused|Abort/);}finally{p.close();}
});

for(const phase of ["resolve","bridge"] as const)test(`switching accounts fences a pending ${phase} response and disposes old downloads`,async()=>{
 const p=await player({deferResolve:phase==="resolve",deferRegistration:phase==="bridge"});try{p.value.play({...song(),readyPlayback:phase==="resolve"?undefined:song().readyPlayback});await until(()=>phase==="resolve"?p.resolvers.length===1:p.registrationPending);const next="90000000-0000-4000-8000-000000000002";await p.profile(next);if(phase==="resolve")p.resolve();else p.register("https://sakura.example/_sakura/audio/old");await tick();assert.equal(p.value.account?.id,next);assert.equal(p.value.track,null);assert.equal(p.media.src,"");assert.equal(p.value.status,"idle");assert.ok(p.disposed.includes(accountId));assert.equal(p.enqueues.length,0);}finally{p.close();}
});

test("logout revokes playing media and disposes account downloads without deleting saved audio",async()=>{
 const p=await player();try{const track=song(),blob=new Blob(["verified local fixture"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(song(2));await tick();const address=p.media.src;await p.value.logout();await tick();assert.equal(p.value.account,null);assert.equal(p.value.track,null);assert.equal(p.value.status,"idle");assert.equal(p.media.src,"");assert.ok(p.revokedUrls.includes(address));assert.ok(p.disposed.includes(accountId));assert.equal(p.location.href,"/login");assert.equal(p.saved.has("audio:"+track.id),true);}finally{p.close();}
});

test("removing the final current queue item releases downloaded media and returns to idle",async()=>{
 const p=await player();try{const track=song(),blob=new Blob(["queue removal fixture"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");const address=p.media.src,entry=p.value.currentEntryId!;assert.ok(address.startsWith("blob:"));p.value.removeQueue(entry);await tick();assert.equal(p.value.track,null);assert.equal(p.value.currentEntryId,null);assert.equal(p.value.status,"idle");assert.equal(p.media.src,"");assert.ok(p.revokedUrls.includes(address));}finally{p.close();}
});

test("queue navigation, repeat and shuffle preserve manual picks and canonical identity",async()=>{
 const p=await player();try{const tracks=[song(),song(2),song(3)];p.value.play(tracks[0],tracks);await until(()=>p.value.status==="playing");p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===tracks[1].id);p.value.previous();await until(()=>p.value.status==="playing"&&p.value.track?.id===tracks[0].id);p.value.setRepeat("one");p.media.currentTime=180;p.media.emit("ended");await tick();assert.equal(p.value.track?.id,tracks[0].id);assert.equal(p.media.currentTime,0);p.value.setRepeat("all");p.value.addQueue(song(4));p.value.setShuffle(true);p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===song(4).id);p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===tracks[0].id);assert.ok(p.enqueues.every(entry=>[1,2,3,4].some(index=>entry.id===song(index).id)));}finally{p.close();}
});

test("ordinary verified streaming avoids automatic full cache work and falls back to the same asset",async()=>{
 const p=await player({bridge:false});try{const track=song();p.value.play(track);await until(()=>p.value.status==="playing");assert.equal(p.media.src,track.readyPlayback!.url);assert.equal(p.enqueues.some(entry=>entry.id===track.id),false);p.media.currentTime=61;p.media.networkFailure(3);await tick();assert.equal(new URL(p.media.src).pathname,`/api/v2/recordings/${track.id}/audio`);assert.equal(new URL(p.media.src).searchParams.get("assetId"),track.readyPlayback!.assetId);assert.equal(p.media.currentTime,61);p.value.pause();p.value.togglePlay();await until(()=>p.value.status==="playing");assert.equal(p.media.currentTime,61);}finally{p.close();}
});

test("a seek during fallback metadata loading replaces the earlier restore position",async()=>{
 const p=await player({bridge:false,deferMetadata:true});try{p.value.play(song());await until(()=>p.value.status==="playing");p.media.metadata();p.media.currentTime=61.2;p.media.networkFailure(3);await tick();p.value.seek(93750);p.media.metadata();await tick();assert.equal(p.media.currentTime,93.75);assert.equal(p.value.positionMs,93750);}finally{p.close();}
});

test("a mid-song outage and recovery retry keep the last position and explicit download",async()=>{
 const p=await player();try{const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(track);await until(()=>p.entries[track.id].requested);p.media.currentTime=25.3;await p.connection(false);p.media.networkFailure(3);await tick();p.media.networkFailure(3);await until(()=>p.value.status==="error");assert.equal(p.value.positionMs,25300);await p.connection(true);p.value.togglePlay();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,25.3);assert.equal(p.entries[track.id].requested,true);}finally{p.close();}
});

test("a rejected repeat-one restart stops automatic transfer work until the next play gesture",async()=>{
 const p=await player();try{const track=song();p.value.play(track);await until(()=>p.value.status==="playing");p.value.setRepeat("one");p.media.currentTime=180;p.media.rejectNextPlay=true;p.media.emit("ended");await until(()=>p.value.status==="paused");assert.deepEqual(p.prepares,[track.id]);assert.equal(p.media.src,"");p.value.togglePlay();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,0);}finally{p.close();}
});

test("account changes release old Blob playback and cannot reuse another account's saved bytes",async()=>{
 const p=await player();try{const track=song(),blob=new Blob(["account-bound audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.value.play(track);await until(()=>p.value.status==="playing");p.value.requestDownload(song(2));await until(()=>p.entries[song(2).id]?.requested);const address=p.media.src,next="90000000-0000-4000-8000-000000000002";await p.profile(next);assert.equal(Object.keys(p.value.downloads).length,0);assert.ok(p.revokedUrls.includes(address));assert.equal(p.value.track,null);assert.equal(p.value.status,"idle");p.value.play(track);await until(()=>p.value.status==="playing");assert.ok(!p.media.src.startsWith("blob:"));assert.equal(p.registrations.at(-1)!.accountId,next);assert.equal(p.saved.has("audio:"+track.id),true);assert.equal(p.entries[song(2).id].requested,true);}finally{p.close();}
});


test("pause and natural ending keep the final audible interval and commit one terminal outcome",async()=>{
 const p=await player({recordListening:true,clock:true});try{
  p.value.play(song(),[song(),song(2)]);await until(()=>p.value.status==="playing");p.advance(1000);p.value.pause();await tick();assert.equal(p.delivered[0].msPlayed,1000);assert.equal(p.delivered[0].finished,false);
  p.value.togglePlay();await until(()=>p.value.status==="playing");p.advance(179000);p.media.paused=true;p.media.emit("ended");await until(()=>p.value.track?.id===song(2).id);await tick();
  const first=p.delivered.filter(chunk=>chunk.recordingId===song().id);assert.equal(first.reduce((sum,c)=>sum+Number(c.msPlayed),0),180000);assert.equal(first.filter(c=>c.completed).length,1);assert.equal(first.some(c=>c.skipped),false);assert.equal(first.at(-1)?.finished,true);
 }finally{p.close();}
});

test("volume boundaries record sounding intervals and exclude muted media movement",async()=>{
 const p=await player({recordListening:true,clock:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.advance(1000);p.value.setVolume(0);await tick();p.advance(9000);p.value.setVolume(.8);await tick();p.advance(1000);p.value.pause();await tick();assert.equal(p.delivered.reduce((sum,c)=>sum+Number(c.msPlayed),0),2000);
 }finally{p.close();}
});

test("native mute changes use the previous sound boundary rather than crediting silent time",async()=>{
 const p=await player({recordListening:true,clock:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.advance(1000);p.media.muted=true;p.media.emit("volumechange");p.advance(9000);p.media.muted=false;p.media.emit("volumechange");p.advance(1000);p.value.pause();await tick();assert.equal(p.delivered.reduce((sum,c)=>sum+Number(c.msPlayed),0),2000);
 }finally{p.close();}
});

test("a settings change fences an older soundtrack response and releases its busy state",async()=>{
 const p=await player({deferSmartQueue:true});try{
  const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);const change=p.value.updateSettings({discovery:.8});await tick();p.resolveSmart([song(4)]);await generated;await change;await tick();assert.equal(p.value.track,null);assert.equal(p.value.queue.length,0);assert.equal(p.value.smartQueueBusy,false);
 }finally{p.close();}
});

test("a new song exclusion fences an older soundtrack response",async()=>{
 const p=await player({deferSmartQueue:true});try{
  const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);p.dispatch("sakura-taste-updated",{accountId,feedback:{target:"recording",targetId:song(4).id,kind:"exclude"}});p.resolveSmart([song(4)]);await generated;await tick();assert.equal(p.value.track,null);assert.equal(p.value.queue.length,0);assert.equal(p.value.smartQueueBusy,false);
 }finally{p.close();}
});

test("collection soundtracks reject songs returned outside the selected source",async()=>{
 const p=await player({smartTracks:[song(1),song(4),song(2)]});try{
  await p.value.smartQueue({scope:"collection",tracks:[song(1),song(2)]});await until(()=>p.value.status==="playing");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(1).id,song(2).id]);
 }finally{p.close();}
});

test("reconnecting reconciles every selective clear performed while this device was away",async()=>{
 const p=await player();try{
  p.setTaste({feedback:[],tasteEvidence:[],historyClearedAt:"2026-11-08T00:00:00Z",historyDeletion:{periodStart:"2026-11-01T00:00:00Z",clearedAt:"2026-11-08T00:00:00Z"},historyDeletions:[{periodStart:"2026-09-01T00:00:00Z",clearedAt:"2026-10-01T00:00:00Z"},{periodStart:"2026-11-01T00:00:00Z",clearedAt:"2026-11-08T00:00:00Z"}]});await p.connection(true);await until(()=>p.historyClears.length===2);assert.deepEqual(p.historyClears.map(clear=>clear.period),["month","week"]);assert.equal(p.saved.get("personalization-clear-marker"),"2026-11-08T00:00:00Z");
 }finally{p.close();}
});


test("leaving a failed audio source records an ending without claiming a deliberate skip",async()=>{
 const p=await player({recordListening:true,clock:true,bridge:false});try{
  p.value.play(song(),[song(),song(2)]);await until(()=>p.value.status==="playing");p.advance(1000);p.media.networkFailure(3);await tick();p.media.networkFailure(3);await until(()=>p.value.status==="error");p.value.next();await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");const failed=p.delivered.filter(chunk=>chunk.recordingId===song().id);assert.equal(failed.reduce((sum,c)=>sum+Number(c.msPlayed),0),1000);assert.equal(failed.some(c=>c.skipped),false);assert.equal(failed.at(-1)?.finished,true);
 }finally{p.close();}
});


test("stale offline feed edits preserve a newer privacy choice and rebase unrelated controls",async()=>{
 const base={privateSession:true,learnFromListening:true,discovery:.35},local={...base,discovery:.7};const draft={settings:local as UserSettings,pending:true,pendingPatch:{learnFromListening:true,discovery:.7},savedAt:Date.now(),serverRevision:2,serverSettings:base,baseSettings:{learnFromListening:true,discovery:.35}};
 const p=await player({preferenceDraft:draft,remoteSettings:{learnFromListening:false,discovery:.35,revision:5}});try{await until(()=>p.value.settings.discovery===.7&&p.value.settings.learnFromListening===false);assert.equal(p.preferenceDraft?.pending,false);assert.equal(p.preferenceDraft?.serverRevision,6);assert.equal(p.preferenceDraft?.serverSettings?.learnFromListening,false);}finally{p.close();}
});

test("a newer slider edit survives an accepted older preference write",async()=>{
 const p=await player({deferSettingsPatch:true});try{
  const first=p.value.updateSettings({discovery:.6});await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);assert.equal(p.settingsRequests[0].body.expectedRevision,0);
  const second=p.value.updateSettings({discovery:.9});await tick();p.resolveSettings(0);await first;await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===2);assert.equal(p.settingsRequests[1].body.discovery,.9);assert.equal(p.settingsRequests[1].body.expectedRevision,1);p.resolveSettings(1);await second;await tick();assert.equal(p.value.settings.discovery,.9);assert.equal(p.preferenceDraft?.pending,false);
 }finally{p.close();}
});

test("a revision conflict refreshes settings and keeps another device's newer same-field choice",async()=>{
 const p=await player({deferSettingsPatch:true});try{
  const change=p.value.updateSettings({discovery:.6});await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);p.conflictSettings({discovery:.85});await change;await tick();assert.equal(p.value.settings.discovery,.85);assert.equal(p.preferenceDraft?.pending,false);assert.equal(p.settingsRequests.length,1);
 }finally{p.close();}
});


test("an older offline intent cannot override a newer field choice that returned to its original value",async()=>{
 const p=await player({deferSettingsPatch:true,remoteSettings:{discovery:.35,fieldRevisions:{discovery:0}}});try{
  const change=p.value.updateSettings({discovery:.6});await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);p.remoteChoice({discovery:.9});p.conflictSettings({discovery:.35});await change;await tick();assert.equal(p.value.settings.discovery,.35);assert.equal(p.preferenceDraft?.pending,false);assert.equal(p.settingsRequests.length,1);
 }finally{p.close();}
});

test("a mounted artist editor cannot stage choices against a newer account baseline",async()=>{
 const p=await player({deferSettingsPatch:true,remoteSettings:{seedArtists:["A"],seedArtistSelections:[],fieldRevisions:{seedArtists:1,seedArtistSelections:1}}});try{
  const baseline=p.value.artistChoiceVersion;p.remoteChoice({seedArtists:["B"],seedArtistSelections:[]});await p.pollTaste();await until(()=>p.value.settings.seedArtists[0]==="B");
  await assert.rejects(p.value.updateSettings({seedArtists:["Stale draft"],seedArtistSelections:[]},{artistChoiceVersion:baseline}),(error:unknown)=>error instanceof UserFacingError&&error.status===409&&error.issue.kind==="validation");
  assert.deepEqual(p.value.settings.seedArtists,["B"]);assert.equal(p.settingsRequests.length,0);
 }finally{p.close();}
});

test("artist edit guards detect a remote change and revert even when visible choices match",async()=>{
 const p=await player({deferSettingsPatch:true,remoteSettings:{seedArtists:["A"],seedArtistSelections:[],fieldRevisions:{seedArtists:0,seedArtistSelections:0}}});try{
  const baseline=p.value.artistChoiceVersion;p.remoteChoice({seedArtists:["B"],seedArtistSelections:[]});p.remoteChoice({seedArtists:["A"],seedArtistSelections:[]});await p.pollTaste();await until(()=>p.value.artistChoiceVersion!==baseline);
  assert.deepEqual(p.value.settings.seedArtists,["A"]);await assert.rejects(p.value.updateSettings({seedArtists:["Stale draft"],seedArtistSelections:[]},{artistChoiceVersion:baseline}));assert.equal(p.settingsRequests.length,0);
 }finally{p.close();}
});

test("unrelated remote settings do not discard the artist editor baseline",async()=>{
 const p=await player({deferSettingsPatch:true,remoteSettings:{seedArtists:["A"],seedArtistSelections:[],fieldRevisions:{seedArtists:0,seedArtistSelections:0}}});try{
  const baseline=p.value.artistChoiceVersion;p.remoteChoice({volume:.31});await p.pollTaste();await until(()=>p.value.settings.volume===.31);assert.equal(p.value.artistChoiceVersion,baseline);
  const save=p.value.updateSettings({seedArtists:["New draft"],seedArtistSelections:[]},{artistChoiceVersion:baseline});await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);p.resolveSettings();await save;assert.deepEqual(p.value.settings.seedArtists,["New draft"]);
 }finally{p.close();}
});


test("an unchanged taste poll preserves cached stories and an active soundtrack request",async()=>{
 const p=await player({deferSmartQueue:true});try{
  p.invalidations.length=0;const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);await p.pollTaste();assert.deepEqual(p.invalidations,[]);assert.equal(p.value.smartQueueBusy,true);p.resolveSmart([song(4)]);await generated;await until(()=>p.value.track?.id===song(4).id&&p.value.status==="playing");
 }finally{p.close();}
});

test("reordered equivalent listening and feedback do not trigger another cache refresh",async()=>{
 const p=await player();try{
  const a={recordingId:song(1).id,audibleMs:1000,playCount:1,completedCount:0,skippedCount:0,lastPlayedAt:"2026-11-01T00:00:00Z",hourWeights:[{hour:1,audibleMs:500},{hour:2,audibleMs:500}]},b={...a,recordingId:song(2).id};const feedback=[{target:"recording",targetId:song(1).id,kind:"snooze",expiresAt:"2026-11-09T00:00:00Z"},{target:"recording",targetId:song(2).id,kind:"less",expiresAt:null}];
  p.setTaste({feedback,tasteEvidence:[a,b],historyClearedAt:null});await p.pollTaste();p.invalidations.length=0;p.setTaste({feedback:[...feedback].reverse(),tasteEvidence:[b,{...a,hourWeights:[...a.hourWeights].reverse()}],historyClearedAt:null});await p.pollTaste();assert.deepEqual(p.invalidations,[]);
 }finally{p.close();}
});

test("new listening updates the journal and Bloom shelf without resetting stories or a requested queue",async()=>{
 const p=await player({deferSmartQueue:true});try{
  p.invalidations.length=0;const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);p.setTaste({feedback:[],tasteEvidence:[{recordingId:song(1).id,audibleMs:1000,playCount:1,completedCount:0,skippedCount:0}],historyClearedAt:null});await p.pollTaste();assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/profile"),true);assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/history"),true);assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/"||item.prefix.includes("bloom")&&item.prefix!=="/api/v2/bloom/shelf"||item.dropData),false);assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/bloom/shelf"),true);assert.equal(p.value.smartQueueBusy,true);p.resolveSmart([song(4)]);await generated;await until(()=>p.value.track?.id===song(4).id&&p.value.status==="playing");
 }finally{p.close();}
});

test("feedback changes refresh recommendations while preserving Bloom and listening caches",async()=>{
 const p=await player({deferSmartQueue:true});try{
  p.invalidations.length=0;const generated=p.value.smartQueue();await until(()=>p.smartRequests.length===1);p.setTaste({feedback:[{target:"recording",targetId:song(4).id,kind:"snooze",expiresAt:null}],tasteEvidence:[],historyClearedAt:null});await p.pollTaste();assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/taste"),true);assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/"||item.prefix.includes("bloom")||item.prefix==="/api/v2/history"||item.prefix==="/api/v2/profile"||item.dropData),false);p.resolveSmart([song(4)]);await generated;await tick();assert.equal(p.value.track,null);
 }finally{p.close();}
});

test("feedback-only clearing leaves valid Bloom and listening data cached",async()=>{
 const p=await player();try{p.invalidations.length=0;p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"all"});await tick();assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/taste"),true);assert.equal(p.invalidations.some(item=>item.prefix==="/api/v2/"||item.prefix.includes("bloom")||item.prefix==="/api/v2/history"||item.prefix==="/api/v2/profile"||item.dropData),false);}finally{p.close();}
});


test("an immediate offline queue after a partial feedback clear keeps older exclusions",async()=>{
 const p=await player({offline:true});try{
  const blob=new Blob(["verified partial-clear audio"],{type:"audio/mpeg"});for(const index of [1,2,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  const old={target:"recording",targetId:song(1).id,kind:"block",expiresAt:null},recent={target:"recording",targetId:song(2).id,kind:"block",expiresAt:null};for(const feedback of [old,recent])p.dispatch("sakura-taste-updated",{accountId,feedback});
  p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"week",feedbackAuthoritative:true,tasteFeedback:[old]});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.equal(p.value.queue.some(entry=>entry.track.id===song(1).id),false);assert.equal(p.value.queue.some(entry=>entry.track.id===song(2).id),true);assert.equal((p.saved.get("personalization-evidence") as {feedback:unknown[]}).feedback.length,1);
 }finally{p.close();}
});

test("a legacy partial clear reply preserves known exclusions until authoritative refresh",async()=>{
 const p=await player({offline:true});try{
  const blob=new Blob(["verified legacy-clear audio"],{type:"audio/mpeg"});for(const index of [1,2]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}p.dispatch("sakura-taste-updated",{accountId,feedback:{target:"recording",targetId:song(1).id,kind:"block",expiresAt:null}});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"month"});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(2).id]);
 }finally{p.close();}
});


test("a feedback choice newer than the clear cutoff survives its delayed reply within one millisecond",async()=>{
 const p=await player({offline:true});try{
  const blob=new Blob(["verified ordered-clear audio"],{type:"audio/mpeg"});for(const index of [1,2,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  const old={target:"recording",targetId:song(1).id,kind:"block",expiresAt:null,updatedAt:"2026-11-08T00:00:00.000001Z"},newer={...old,targetId:song(2).id,updatedAt:"2026-11-08T00:00:00.000004Z"};p.dispatch("sakura-taste-updated",{accountId,feedback:old});p.dispatch("sakura-taste-updated",{accountId,feedback:newer});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"week",cutoff:"2026-11-08T00:00:00.000003Z",feedbackAuthoritative:true,tasteFeedback:[old]});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(3).id]);
 }finally{p.close();}
});

test("a newer undo cannot be reversed by an older clear reply",async()=>{
 const p=await player({offline:true});try{
  const blob=new Blob(["verified ordered-undo audio"],{type:"audio/mpeg"});for(const index of [1,2]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  const old={target:"recording",targetId:song(1).id,kind:"block",expiresAt:null,updatedAt:"2026-11-08T00:00:00.000001Z"};p.dispatch("sakura-taste-updated",{accountId,feedback:old});p.dispatch("sakura-taste-updated",{accountId,removedTargetId:song(1).id,target:"recording",mutationAt:"2026-11-08T00:00:00.000004Z"});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"week",cutoff:"2026-11-08T00:00:00.000003Z",feedbackAuthoritative:true,tasteFeedback:[old]});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.equal(p.value.queue.some(entry=>entry.track.id===song(1).id),true);
 }finally{p.close();}
});

test("a delayed pre-clear choice response cannot recreate an erased exclusion",async()=>{
 const p=await player({offline:true});try{
  const track=song(1),blob=new Blob(["verified erased-choice audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"all",cutoff:"2026-11-08T00:00:00.000003Z",feedbackAuthoritative:true,tasteFeedback:[]});p.dispatch("sakura-taste-updated",{accountId,feedback:{target:"recording",targetId:track.id,kind:"block",expiresAt:null,updatedAt:"2026-11-08T00:00:00.000002Z"}});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.equal(p.value.track?.id,track.id);
 }finally{p.close();}
});

test("a history-erasure response preserves feedback changed while its taste read was in flight",async()=>{
 const p=await player();try{
  p.holdTaste();await p.pollTaste();const feedback={target:"recording",targetId:song(1).id,kind:"block",expiresAt:null,updatedAt:"2026-11-08T00:00:00.000004Z"};p.dispatch("sakura-taste-updated",{accountId,feedback});p.resolveTaste({feedback:[],tasteEvidence:[],historyClearedAt:"2026-11-08T00:00:00Z",historyDeletion:{periodStart:null,clearedAt:"2026-11-08T00:00:00Z"}});await until(()=>p.historyClears.length>0);await tick();const retained=(p.saved.get("personalization-evidence") as {feedback:Array<typeof feedback>}).feedback;assert.equal(retained.length,1);assert.equal(retained[0].targetId,feedback.targetId);assert.equal(retained[0].updatedAt,feedback.updatedAt);
 }finally{p.close();}
});


test("older exclusions beyond the recent five hundred choices still apply to offline playback",async()=>{
 const p=await player();try{
  const choices=Array.from({length:500},(_,index)=>({target:"recording",targetId:song(index+2).id,kind:"block",expiresAt:null}));choices.push({target:"recording",targetId:song(1).id,kind:"block",expiresAt:null});p.setTaste({feedback:choices,tasteEvidence:[],historyClearedAt:null});await p.pollTaste();const blob=new Blob(["verified older-exclusion audio"],{type:"audio/mpeg"});for(const index of [1,502]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}await p.connection(false);await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.deepEqual(p.value.queue.map(entry=>entry.track.id),[song(502).id]);
 }finally{p.close();}
});


test("an older clear reply cannot restore choices erased by a newer clear",async()=>{
 const p=await player({offline:true});try{const track=song(1),blob=new Blob(["verified newer-clear audio"],{type:"audio/mpeg"});p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"all",cutoff:"2026-11-08T00:00:00.000005Z",feedbackAuthoritative:true,tasteFeedback:[]});p.dispatch("sakura-personalization-cleared",{accountId,scope:"feedback",period:"week",cutoff:"2026-11-08T00:00:00.000003Z",feedbackAuthoritative:true,tasteFeedback:[{target:"recording",targetId:track.id,kind:"block",expiresAt:null,updatedAt:"2026-11-01T00:00:00Z"}]});await p.value.smartQueue({scope:"downloads"});await until(()=>p.value.status==="playing");assert.equal(p.value.track?.id,track.id);}finally{p.close();}
});

for(const scope of ["history","all"] as const)for(const receipt of ["older","duplicate"] as const)test(`${receipt==="older"?"an":"a"} ${receipt} ${scope} clear receipt preserves newer listening and its current event`,async()=>{
 const p=await player({recordListening:true,clock:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const newer="2026-11-08T00:00:00.000005Z";
  p.dispatch("sakura-personalization-cleared",{accountId,scope,period:"all",cutoff:newer,feedbackAuthoritative:true,tasteFeedback:[]});
  p.advance(1000);p.value.pause();await tick();p.value.togglePlay();await until(()=>p.value.status==="playing");p.advance(2000);
  const cutoff=receipt==="older"?"2026-11-08T00:00:00.000003Z":newer;
  p.dispatch("sakura-personalization-cleared",{accountId,scope,period:"week",cutoff,feedbackAuthoritative:true,tasteFeedback:[]});p.value.pause();await tick();
  assert.equal(p.delivered.reduce((sum,chunk)=>sum+Number(chunk.msPlayed),0),3000);
  assert.equal(new Set(p.delivered.map(chunk=>chunk.eventId)).size,1);
  assert.equal((p.saved.get("personalization-evidence") as {history:Array<{audibleMs:number}>}).history[0].audibleMs,3000);
  assert.equal(p.saved.get("personalization-clear-marker"),newer);
  assert.equal(p.historyClears.length,2);assert.equal(p.historyClears[1].period,"week");
 }finally{p.close();}
});

test("cross-device history clears retain their microsecond ordering within one millisecond",async()=>{
 const p=await player();try{
  const older="2026-11-08T00:00:00.000003Z",newer="2026-11-08T00:00:00.000005Z";
  p.dispatch("sakura-personalization-cleared",{accountId,scope:"history",period:"week",cutoff:older});await tick();
  p.setTaste({feedback:[],tasteEvidence:[],historyClearedAt:newer,historyDeletions:[{periodStart:"2026-11-01T00:00:00.000005Z",clearedAt:newer},{periodStart:null,clearedAt:older}]});await p.pollTaste();await tick();
  assert.equal(p.historyClears.length,2);assert.equal(p.historyClears[1].period,"week");assert.equal(p.saved.get("personalization-clear-marker"),newer);assert.deepEqual(p.preparationPinReleases,[accountId,accountId]);
 }finally{p.close();}
});

test("an in-flight history reconciliation cannot restore data erased by a newer clear",async()=>{
 const p=await player({recordListening:true,clock:true,deferHistoryClear:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const older="2026-11-08T00:00:00.000003Z",newer="2026-11-08T00:00:00.000005Z";
  p.setTaste({feedback:[],tasteEvidence:[{recordingId:song().id,audibleMs:9000,playCount:1,completedCount:0,skippedCount:0}],historyClearedAt:older,historyDeletion:{periodStart:null,clearedAt:older}});await p.pollTaste();assert.equal(p.historyClears.length,1);
  p.dispatch("sakura-personalization-cleared",{accountId,scope:"history",period:"all",cutoff:newer});p.advance(1000);p.value.pause();await tick();
  p.resolveHistoryClear(0);await tick();await tick();
  assert.equal((p.saved.get("personalization-evidence") as {history:Array<{audibleMs:number}>}).history[0].audibleMs,1000);assert.equal(p.saved.get("personalization-clear-marker"),newer);
  p.resolveHistoryClear(1);
 }finally{p.close();}
});

test("a remote timezone change refreshes calendar views once and retains cached data",async()=>{
 const p=await player();try{
  p.invalidations.length=0;p.remoteChoice({timeZone:"Asia/Tokyo"});await p.pollTaste();await until(()=>p.value.settings.timeZone==="Asia/Tokyo");
  for(const prefix of ["/api/v2/profile","/api/v2/history","/api/v2/bloom/shelf"])assert.equal(p.invalidations.some(item=>prefix.startsWith(item.prefix)),true,prefix);
  assert.equal(p.invalidations.some(item=>item.dropData),false);
  p.invalidations.length=0;await p.pollTaste();assert.deepEqual(p.invalidations,[]);
 }finally{p.close();}
});

test("listening and feedback recorded during local history reconciliation survive its older snapshot",async()=>{
 const p=await player({recordListening:true,clock:true,deferHistoryClear:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");const cutoff="2026-11-08T00:00:00.000003Z";
  p.setTaste({feedback:[],tasteEvidence:[{recordingId:song().id,audibleMs:9000,playCount:1,completedCount:0,skippedCount:0}],historyClearedAt:cutoff,historyDeletion:{periodStart:"2026-11-01T00:00:00.000003Z",clearedAt:cutoff}});await p.pollTaste();
  const feedback={target:"recording",targetId:song(2).id,kind:"block",expiresAt:null,updatedAt:"2026-11-08T00:00:00.000005Z"};p.dispatch("sakura-taste-updated",{accountId,feedback});p.advance(1000);p.value.pause();await tick();p.resolveHistoryClear();await tick();await tick();
  const retained=p.saved.get("personalization-evidence") as {history:Array<{audibleMs:number}>;feedback:Array<typeof feedback>};assert.equal(retained.history[0].audibleMs,10000);assert.equal(retained.feedback[0].targetId,feedback.targetId);
 }finally{p.close();}
});


test("duplicate metadata and duration notifications cannot rewind an already restored transport",async()=>{
 const p=await player({bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.value.seek(31500);p.media.currentTime=38.25;
  for(const event of ["loadedmetadata","durationchange","loadedmetadata"]){p.media.emit(event);await tick();}
  assert.equal(p.media.currentTime,38.25);p.media.emit("timeupdate");await tick();assert.equal(p.value.positionMs,38250);
 }finally{p.close();}
});

for(const duration of [Number.POSITIVE_INFINITY,Number.NaN])test(`initial playback with ${String(duration)} duration keeps advancing when metadata finally arrives`,async()=>{
 const p=await player({bridge:false,deferMetadata:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.duration=duration;p.media.currentTime=7.25;
  p.media.emit("timeupdate");await tick();assert.equal(p.value.positionMs,7250);
  p.media.metadata();await tick();assert.equal(p.media.currentTime,7.25);
  p.media.currentTime=9.5;p.media.emit("durationchange");p.media.emit("timeupdate");await tick();assert.equal(p.value.positionMs,9500);
 }finally{p.close();}
});

test("a replacement stream restores a saved position once even with an infinite duration",async()=>{
 const p=await player({bridge:false,deferMetadata:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.metadata();p.value.seek(31500);await tick();
  p.media.networkFailure();await tick();p.media.duration=Number.POSITIVE_INFINITY;p.media.emit("loadedmetadata");await tick();assert.equal(p.media.currentTime,31.5);
  p.media.currentTime=38.25;p.media.metadata();p.media.emit("timeupdate");await tick();assert.equal(p.value.positionMs,38250);
 }finally{p.close();}
});

for(const duration of [Number.POSITIVE_INFINITY,Number.NaN])test(`an advancing source with ${String(duration)} duration preserves its live position through recovery`,async()=>{
 const p=await player({bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.duration=duration;p.media.currentTime=56.75;
  p.media.emit("timeupdate");await tick();assert.equal(p.value.positionMs,56750);p.media.networkFailure();await tick();
  assert.equal(p.media.currentTime,56.75);assert.equal(p.value.positionMs,56750);
 }finally{p.close();}
});

test("the original playback speed and pitch survive source replacement and unexpected browser rate changes",async()=>{
 const p=await player({bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");
  p.media.playbackRate=1.2;p.media.defaultPlaybackRate=.8;p.media.preservesPitch=false;p.media.emit("ratechange");
  assert.equal(p.media.playbackRate,1);assert.equal(p.media.defaultPlaybackRate,1);assert.equal(p.media.preservesPitch,true);
  p.media.currentTime=32.5;p.media.networkFailure();await tick();assert.equal(p.media.playbackRate,1);assert.equal(p.media.currentTime,32.5);
 }finally{p.close();}
});

test("choosing None while an older audio technology save is pending keeps dry playback after acknowledgement and reconnect",async()=>{
 const p=await player({bridge:false,deferSettingsPatch:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=29;
  const enhanced=p.value.updateSettings({audioTechnology:"warmth"});await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);
  const original=p.value.updateSettings({audioTechnology:"none"});await tick();assert.equal(p.value.settings.audioTechnology,"none");assert.equal(p.soundModes.at(-1),"none");
  p.resolveSettings(0);await enhanced;assert.equal(p.value.settings.audioTechnology,"none");
  await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===2);p.resolveSettings(1);await original;
  await p.connection(false);await p.connection(true);await tick();
  assert.equal(p.value.settings.audioTechnology,"none");assert.equal(p.preferenceDraft?.settings.audioTechnology,"none");assert.equal(p.soundModes.at(-1),"none");assert.equal(p.media.currentTime,29);assert.equal(p.value.status,"playing");
 }finally{p.close();}
});


test("repeated headset or OS Play commands keep an already playing recording and resume a paused one",async()=>{
 const p=await player({bridge:false});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=42.5;
  p.mediaActions.get("play")!({action:"play"});p.mediaActions.get("play")!({action:"play"});await tick();assert.equal(p.value.status,"playing");assert.equal(p.media.currentTime,42.5);
  p.mediaActions.get("pause")!({action:"pause"});await tick();assert.equal(p.value.status,"paused");p.mediaActions.get("play")!({action:"play"});await until(()=>p.value.status==="playing");assert.equal(p.media.currentTime,42.5);
 }finally{p.close();}
});

test("rapid duplicate like presses wait for one durable choice before sending its operation",async()=>{
 const p=await player({deferFavoriteStorage:true});try{
  const first=p.value.toggleLike(song()),second=p.value.toggleLike(song());await tick();assert.equal(p.favoriteRequests.length,0);assert.equal(p.favoriteWrites.length,1);assert.equal(p.value.liked.has(song().id),true);
  p.releaseFavoriteStorage();await Promise.all([first,second]);assert.equal(p.favoriteRequests.length,1);assert.ok(p.favoriteRequests[0].operationId);assert.deepEqual(p.favoriteAcks,[p.favoriteRequests[0].operationId]);assert.equal(p.value.liked.has(song().id),true);
 }finally{p.releaseFavoriteStorage();p.close();}
});

test("total favorite storage failure surfaces a notice and sends no undurable operation",async()=>{
 const p=await player({failFavoriteStorage:true});try{
  await p.value.toggleLike(song());assert.equal(p.favoriteRequests.length,0);assert.equal(p.favoriteAcks.length,0);assert.equal(p.value.notice?.issue.kind,"storage");
 }finally{p.close();}
});

test("later like gestures stay responsive while the local journal is still writing",async()=>{
 const p=await player({deferFavoriteStorage:true});try{
  const first=p.value.toggleLike(song());await tick();assert.equal(p.value.liked.has(song().id),true);
  const second=p.value.toggleLike(song());await tick();assert.equal(p.value.liked.has(song().id),false);
  assert.equal(p.favoriteRequests.length,0);assert.equal(p.favoriteWrites.length,2);
  p.releaseFavoriteStorage();await Promise.all([first,second]);await until(()=>p.favoriteAcks.length===1);
  assert.equal(p.favoriteRequests.length,1);assert.equal(p.favoriteRequests[0].liked,false);assert.equal(p.value.liked.has(song().id),false);
 }finally{p.releaseFavoriteStorage();p.close();}
});

test("unlike then like responds immediately while the unlike receipt is stalled",async()=>{
 let release:(()=>void)|undefined;
 const p=await player({favoriteResponse:async change=>{if(!change.liked)await new Promise<void>(resolve=>release=resolve);return {...change,accepted:true,revision:Number((change as {baseRevision?:number}).baseRevision??0)+1};}});
 try{
  await p.value.toggleLike(song());assert.equal(p.value.liked.has(song().id),true);
  const unlike=p.value.toggleLike(song());await until(()=>p.favoriteRequests.length===2);assert.equal(p.value.liked.has(song().id),false);
  await p.value.toggleLike(song());assert.equal(p.value.liked.has(song().id),true);assert.equal(p.favoriteRequests.length,2);assert.equal(p.value.notice,null);
  const latest=p.favoriteWrites.at(-1)?.[song().id];assert.equal(latest?.liked,true);
  release!();await unlike;await until(()=>p.favoriteAcks.length===3);
  assert.deepEqual(p.favoriteRequests.map(change=>change.liked),[true,false,true]);
  assert.deepEqual(p.favoriteRequests.map(change=>(change as {baseRevision?:number}).baseRevision),[0,1,2]);
  assert.equal(p.favoriteRequests[2].operationId,latest?.operationId);assert.equal(p.value.liked.has(song().id),true);
 }finally{release?.();p.close();}
});

test("offline boot and repeated local library and preference changes stay quiet",async()=>{
 const p=await player({offline:true});try{
  assert.equal(p.value.booting,false);assert.equal(p.value.notice,null);
  await p.value.toggleLike(song());await p.value.toggleLike(song());await p.value.toggleLike(song());
  assert.equal(p.value.liked.has(song().id),true);assert.equal(p.favoriteRequests.length,0);
  await p.value.updateSettings({theme:"dark",lyricReading:true});
  assert.equal(p.value.settings.theme,"dark");assert.equal(p.preferenceDraft?.pendingPatch?.lyricReading,true);
  assert.equal(p.settingsRequests.length,0);assert.equal(p.value.notice,null);
  await p.connection(true);await until(()=>p.favoriteAcks.length===1);
  assert.equal(p.favoriteRequests.length,1);assert.equal(p.favoriteRequests[0].liked,true);assert.equal(p.value.notice,null);
 }finally{p.close();}
});

test("a lost committed unlike receipt is recovered before the user's newer re-like",async()=>{
 let revision=0,liked=false,lost=false;const receipts=new Map<string,{recordingId:string;liked:boolean;operationId:string;accepted:boolean;revision:number}>();
 const p=await player({favoriteResponse:change=>{
  const prior=receipts.get(change.operationId);if(prior)return {...prior,liked,revision};
  assert.equal((change as {baseRevision?:number}).baseRevision,revision);
  liked=change.liked;const receipt={...change,accepted:true,revision:++revision};receipts.set(change.operationId,receipt);
  if(!change.liked&&!lost){lost=true;throw new TypeError("Failed to fetch");}return receipt;
 }});
 try{
  await p.value.toggleLike(song());await p.value.toggleLike(song());assert.equal(liked,false);assert.equal(p.value.notice,null);
  const predecessor=p.favoriteRequests[1];assert.equal((p.saved.get("favorite-delivery:"+song().id) as FavoriteIntent).operationId,predecessor.operationId);
  await p.value.toggleLike(song());assert.equal(p.value.liked.has(song().id),true);await until(()=>p.favoriteAcks.length===3);
  assert.equal(p.favoriteRequests.length,4);assert.equal(p.favoriteRequests[2].operationId,predecessor.operationId);assert.equal(p.favoriteRequests[3].liked,true);assert.equal((p.favoriteRequests[3] as {baseRevision?:number}).baseRevision,2);
  assert.equal(liked,true);assert.equal(p.value.liked.has(song().id),true);assert.equal(p.saved.has("favorite-delivery:"+song().id),false);assert.equal(p.value.notice,null);
 }finally{p.close();}
});

test("reopening recovers a dispatched predecessor before syncing the saved newer favorite",async()=>{
 const predecessor:FavoriteIntent={track:song(),liked:false,operationId:"lost-unlike",createdAt:10,baseRevision:1};
 const latest:FavoriteIntent={track:song(),liked:true,operationId:"saved-relike",createdAt:11,baseRevision:1};
 const p=await player({deviceData:{["favorite-delivery:"+song().id]:predecessor,"favorite-draft":{likedIds:[song().id],pending:{[song().id]:latest},savedAt:11,revisions:{[song().id]:1}}},favoriteResponse:change=>{
  if(change.operationId===predecessor.operationId)return {...change,accepted:true,liked:false,revision:2};
  assert.equal(change.operationId,latest.operationId);assert.equal((change as {baseRevision?:number}).baseRevision,2);return {...change,accepted:true,revision:3};
 }});
 try{await until(()=>p.favoriteAcks.length===2);assert.deepEqual(p.favoriteRequests.map(change=>change.operationId),[predecessor.operationId,latest.operationId]);assert.equal(p.value.liked.has(song().id),true);assert.equal(p.saved.has("favorite-delivery:"+song().id),false);assert.equal(p.value.notice,null);}finally{p.close();}
});

test("requested downloads prepare their lyrics and transliteration without waiting for playback",async()=>{
 const p=await player({remoteSettings:{lyricReading:true,japaneseReading:true}});try{
  await until(()=>p.preferenceDraft?.pending===false);
  p.value.requestDownload(song(9));await until(()=>p.preferredWarmups.some(warm=>warm.track.id===song(9).id));
  const warm=p.preferredWarmups.find(warm=>warm.track.id===song(9).id)!;
  assert.equal(warm.accountId,accountId);assert.equal(warm.preferences.lyricReading,true);assert.equal(warm.signal.aborted,false);assert.equal(p.value.track,null);
 }finally{p.close();}
});

test("large download batches prepare lyrics and transliteration with bounded background work",async()=>{
 let release:()=>void=()=>{};const readingWarmupWait=new Promise<void>(resolve=>release=resolve);
 const p=await player({readingWarmupWait});try{
  for(let index=10;index<20;index++)p.value.requestDownload(song(index));
  await tick();await tick();assert.equal(p.preferredWarmups.length,2);
  release();await until(()=>p.preferredWarmups.length===10);
  assert.equal(new Set(p.preferredWarmups.map(warm=>warm.track.id)).size,10);assert.equal(p.value.track,null);
 }finally{release();p.close();}
});

test("a duplicate receipt adopts the newer remote unlike without resurrecting the song",async()=>{
 const p=await player({favoriteReceipt:{liked:false,accepted:true}});try{
  await p.value.toggleLike(song());assert.equal(p.favoriteRequests.length,1);assert.equal(p.favoriteAcks.length,1);assert.equal(p.value.liked.has(song().id),false);
 }finally{p.close();}
});

test("an unrelated favorite receipt cannot acknowledge a pending local choice",async()=>{
 const p=await player({favoriteReceipt:{operationId:"another-operation",accepted:true}});try{
  await p.value.toggleLike(song());assert.equal(p.favoriteAcks.length,0);assert.equal(p.value.liked.has(song().id),true);assert.equal(p.value.notice,null);
 }finally{p.close();}
});

for(const [label,response] of [
 ["empty",()=>({})],
 ["null",()=>null],
 ["liked only",(change:{liked:boolean})=>({liked:change.liked})],
 ["missing operation ID",(change:{liked:boolean})=>({liked:change.liked,accepted:true})],
 ["missing acceptance",(change:{liked:boolean;operationId:string})=>({liked:change.liked,operationId:change.operationId})],
 ["missing confirmed choice",(change:{operationId:string})=>({operationId:change.operationId,accepted:true})],
 ["nonboolean confirmed choice",(change:{operationId:string})=>({liked:"yes",operationId:change.operationId,accepted:true})],
 ["explicit refusal",(change:{liked:boolean;operationId:string})=>({...change,accepted:false})],
 ["missing revision",(change:{liked:boolean;operationId:string})=>({...change,accepted:true})],
 ["invalid revision",(change:{liked:boolean;operationId:string})=>({...change,accepted:true,revision:"1"})],
 ["mismatched recording",(change:{liked:boolean;operationId:string})=>({...change,recordingId:"another-recording",accepted:true,revision:1})],
] as const)test(`a ${label} 2xx favorite receipt retains its durable operation until a valid retry`,async()=>{
 let healthy=false;
 const p=await player({favoriteResponse:change=>healthy?{...change,accepted:true,revision:1}:response(change)});
 try{
  await p.value.toggleLike(song());assert.equal(p.favoriteRequests.length,1);assert.equal(p.favoriteAcks.length,0);assert.equal(p.value.liked.has(song().id),true);assert.equal(p.value.notice,null);
  const original=p.favoriteRequests[0],durable=p.favoriteWrites.at(-1)?.[song().id];assert.equal(durable?.operationId,original.operationId);assert.equal(durable?.liked,true);
  healthy=true;await p.connection(true);await until(()=>p.favoriteAcks.length===1);
  assert.equal(p.favoriteRequests.length,2);assert.deepEqual(p.favoriteRequests[1],original);assert.deepEqual(p.favoriteAcks,[original.operationId]);assert.equal(p.value.liked.has(song().id),true);
 }finally{p.close();}
});

for(const [label,response]of [
 ["empty",{}],
 ["missing revision",{settings:{discovery:.66,fieldRevisions:{discovery:1}}}],
 ["invalid revision",{settings:{discovery:.66,revision:"1",fieldRevisions:{discovery:1}}}],
 ["missing field revision",{settings:{discovery:.66,revision:1}}],
 ["future field revision",{settings:{discovery:.66,revision:1,fieldRevisions:{discovery:2}}}],
 ["mismatched choice",{settings:{discovery:.2,revision:1,fieldRevisions:{discovery:1}}}],
]as const)test(`a ${label} 200 settings response retains the exact durable operation until a valid retry`,async()=>{
 const p=await player({deferSettingsPatch:true});try{
  await p.value.updateSettings({discovery:.66});assert.equal(p.settingsRequests.length,0);
  await new Promise(resolve=>setTimeout(resolve,210));await until(()=>p.settingsRequests.length===1);
  const operation=p.preferenceDraft?.pendingOperations?.discovery;assert.ok(operation);
  p.settingsRequests[0].resolve(response);await tick();await tick();assert.equal(p.value.notice,null);
  assert.equal(p.preferenceDraft?.pending,true);assert.equal(p.preferenceDraft?.pendingPatch?.discovery,.66);assert.equal(p.preferenceDraft?.pendingOperations?.discovery.operationId,operation.operationId);assert.equal(p.saved.has("preference-ack:"+operation.operationId),false);assert.equal(p.value.settings.discovery,.66);
  await p.connection(true);await until(()=>p.settingsRequests.length===2);assert.equal(p.settingsRequests[1].body.discovery,.66);assert.equal(p.preferenceDraft?.pendingOperations?.discovery.operationId,operation.operationId);
  p.resolveSettings(1);await until(()=>p.preferenceDraft?.pending===false);assert.equal(p.saved.has("preference-ack:"+operation.operationId),true);assert.equal(p.value.settings.discovery,.66);
 }finally{p.close();}
});

test("a first-delivery favorite conflict adopts and durably confirms the newer remote unlike",async()=>{
 let conflict=true;const p=await player({favoriteResponse:change=>conflict?{...change,liked:false,revision:4,accepted:true,conflict:true}:{...change,revision:5,accepted:true,conflict:false}});try{
  await p.value.toggleLike(song());assert.equal(p.favoriteRequests.length,1);const first=p.favoriteRequests[0] as {baseRevision?:number;operationId:string};assert.equal(first.baseRevision,0);assert.deepEqual(p.favoriteAcks,[first.operationId]);assert.equal(p.value.liked.has(song().id),false);assert.match(p.value.toast,/another device/);
  assert.deepEqual(JSON.parse(JSON.stringify(p.saved.get("favorite-confirmation:"+first.operationId))),{recordingId:song().id,liked:false,revision:4});const draft=p.saved.get("favorite-draft") as {likedIds:string[];pending:Record<string,FavoriteIntent>;revisions:Record<string,number>};assert.equal(draft.likedIds.includes(song().id),false);assert.equal(Object.keys(draft.pending).length,0);assert.equal(draft.revisions[song().id],4);
  conflict=false;await p.value.toggleLike(song());const next=p.favoriteRequests[1] as {baseRevision?:number;operationId:string};assert.equal(next.baseRevision,4);assert.notEqual(next.operationId,first.operationId);assert.equal(p.value.liked.has(song().id),true);
 }finally{p.close();}
});

test("the compact favorite snapshot preserves the newer unlike revision without walking card pages",async()=>{
 const p=await player();try{
  const id=song().id;p.saved.set("library-pages",[
   {recordings:[{recordingId:id}],favoriteRevisions:{[id]:1},favoriteStates:{[id]:{liked:true,revision:1}},nextCursor:"page-two"},
   {recordings:[],favoriteRevisions:{[id]:2},favoriteStates:{[id]:{liked:false,revision:2}},nextCursor:null},
  ]);
  await p.connection(true);await until(()=>!p.saved.has("library-pages"));assert.equal(p.requests.some(path=>path.includes("cursor=page-two")),false);await tick();await tick();assert.equal(p.value.liked.has(id),false);
  const draft=p.saved.get("favorite-draft") as {likedIds:string[];revisions:Record<string,number>};assert.equal(draft.likedIds.includes(id),false);assert.equal(draft.revisions[id],2);
 }finally{p.close();}
});

test("automatic continuation preserves manual picks and the playing recording",async()=>{
 const p=await player({autoplay:true});try{
  p.value.play(song(1));p.value.addQueue(song(3));await until(()=>p.value.status==="playing"&&p.value.queue.some(entry=>entry.track.id===song(4).id));
  assert.equal(p.value.track?.id,song(1).id);const current=p.value.queue.findIndex(entry=>entry.entryId===p.value.currentEntryId);assert.equal(p.value.queue[current+1].track.id,song(3).id);assert.equal(p.value.queue[current+1].priority,"manual");assert.ok(p.value.queue.some(entry=>entry.track.id===song(5).id&&entry.context==="autoplay"));
 }finally{p.close();}
});

test("repeat all cycles only now playing and Added by you without requesting automatic continuation",async()=>{
 const p=await player({autoplay:true,deferSmartQueue:true});try{
  p.value.play(song(1));p.value.addQueue(song(3));p.value.setRepeat("all");await until(()=>p.value.status==="playing");await tick();assert.equal(p.smartRequests.length,0);
  p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===song(3).id);p.value.next();await until(()=>p.value.status==="playing"&&p.value.track?.id===song(1).id);assert.equal(p.smartRequests.length,0);
  p.value.setRepeat("off");await until(()=>p.smartRequests.length===1);
 }finally{p.close();}
});

test("a delayed automatic continuation cannot append against a newer selected song",async()=>{
 const p=await player({autoplay:true,deferSmartQueue:true});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);p.value.play(song(2));await until(()=>p.value.status==="playing"&&p.value.track?.id===song(2).id);
  p.resolveSmart([song(4)],0);await tick();await tick();assert.equal(p.value.track?.id,song(2).id);assert.equal(p.value.queue.some(entry=>entry.track.id===song(4).id),false);
 }finally{p.close();}
});

test("offline automatic continuation cycles verified saved songs without a resolver request",async()=>{
 const p=await player({autoplay:true,offline:true});try{
  const blob=new Blob(["saved offline continuation"],{type:"audio/mpeg"});for(const index of [1,2,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.value.queue.length>=3);assert.ok(p.value.queue.slice(1).every(entry=>entry.localOnly&&[song(2).id,song(3).id].includes(entry.track.id)));assert.equal(p.requests.some(path=>path==="/api/v2/smart-queue"||path.includes("recordings/resolve")),false);
 }finally{p.close();}
});

test("an automatic request yields to an explicit soundtrack action while it is pending",async()=>{
 const p=await player({autoplay:true,deferSmartQueue:true});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);const explicit=p.value.smartQueue({append:true});await until(()=>p.smartRequests.length===2);
  p.resolveSmart([song(4)],0);await tick();assert.equal(p.value.queue.some(entry=>entry.track.id===song(4).id),false);p.resolveSmart([song(5)],1);await explicit;assert.equal(p.value.queue.some(entry=>entry.track.id===song(5).id),true);
 }finally{p.close();}
});

test("canceling a download in its staging tick prevents an acquisition from starting",async()=>{
 const p=await player();try{
  p.value.requestDownload(song());p.value.cancelDownload(song().id);await tick();await tick();assert.deepEqual(p.enqueues,[]);assert.equal(Object.keys(p.entries).length,0);
 }finally{p.close();}
});


test("review: offline auto-next bypasses unavailable contextual songs in favor of downloaded audio",async()=>{
 const p=await player({autoplay:true,offline:true,bridge:false});try{
  const blob=new Blob(["offline review audio"],{type:"audio/mpeg"});for(const index of [1,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing"&&p.value.queue.some(entry=>entry.track.id===song(3).id));
  p.media.paused=true;p.media.emit("ended");await tick();await tick();await tick();
  assert.equal(p.value.track?.id,song(3).id);assert.equal(p.value.status,"playing");assert.ok(p.value.parkedPicks.some(entry=>entry.track.id===song(2).id));
 }finally{p.close();}
});

for(const repeat of ["off","one","all"] as const)test(`review: delayed background sleep expiry stops the ${repeat} repeat mode before native ended`,async()=>{
 const p=await player({bridge:false,remoteSettings:{repeat}});try{
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing");p.value.setSleepTimer(1);
  p.setWallClock(Date.now()+120000);p.media.paused=true;p.media.emit("ended");await tick();await tick();
  assert.equal(p.value.track?.id,song(1).id);assert.equal(p.value.status,"paused");assert.equal(p.media.paused,true);
 }finally{p.close();}
});

test("review: a broken generated recording yields to another prepared queue song",async()=>{
 const p=await player({autoplay:true,bridge:false,smartTracks:[song(2),song(3),song(4)]});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.value.queue.some(entry=>entry.track.id===song(3).id));
  p.media.paused=true;p.media.emit("ended");await until(()=>p.value.status==="playing"&&p.value.track?.id===song(2).id);
  p.media.networkFailure(3);await tick();p.media.networkFailure(3);await tick();await tick();await tick();
  assert.equal(p.value.track?.id,song(3).id);assert.equal(p.value.status,"playing");
 }finally{p.close();}
});


test("review: sleep expiry cannot be undone by a delayed automatic queue response",async()=>{
 const p=await player({autoplay:true,deferSmartQueue:true,bridge:false});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);
  p.media.paused=true;p.media.emit("ended");await until(()=>p.value.status==="buffering");
  p.setWallClock(1000000000000);p.value.setSleepTimer(1);p.setWallClock(1000000060000);assert.equal(await p.fireTimer(60000),true);assert.equal(p.value.status,"paused");
  p.resolveSmart([song(2)],0);await tick();await tick();await tick();assert.equal(p.smartRequests.length,1);
  assert.equal(p.value.status,"paused");assert.equal(p.media.paused,true);assert.equal(p.value.track?.id,song(1).id);
 }finally{p.close();}
});

test("review: an unsupported prepared offline blob yields to another saved automatic song",async()=>{
 const p=await player({autoplay:true,offline:true,bridge:false});try{
  const blob=new Blob(["verified prepared review audio"],{type:"audio/mpeg"});for(const index of [1,2,3]){const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});}
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.value.queue.length>=3&&p.objectUrls.length>=3);
  const current=p.value.queue.findIndex(entry=>entry.entryId===p.value.currentEntryId),following=p.value.queue.slice(current+1),expected=following[1].track.id;
  const nativePlay=p.media.play.bind(p.media);let failed=false;p.media.play=async()=>{if(!failed){failed=true;throw new DOMException("The prepared codec is unsupported","NotSupportedError");}return nativePlay();};
  p.media.paused=true;p.media.emit("ended");await tick();await tick();await tick();await tick();
  assert.equal(p.value.track?.id,expected);assert.equal(p.value.status,"playing");assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
 }finally{p.close();}
});

test("review: a failed manual recording remains visible and retains the listener's queue choice",async()=>{
 const p=await player({autoplay:true,bridge:false,smartTracks:[song(3),song(4)]});try{
  p.value.play(song(1));p.value.addQueue(song(2));await until(()=>p.value.status==="playing"&&p.value.queue.some(entry=>entry.track.id===song(3).id));
  const chosen=p.value.queue.find(entry=>entry.track.id===song(2).id&&entry.priority==="manual")!;
  p.media.paused=true;p.media.emit("ended");await until(()=>p.value.status==="playing"&&p.value.currentEntryId===chosen.entryId);
  p.media.networkFailure(3);await tick();p.media.networkFailure(3);await until(()=>p.value.status==="error");
  assert.equal(p.value.currentEntryId,chosen.entryId);assert.equal(p.value.queue.find(entry=>entry.entryId===chosen.entryId)?.priority,"manual");assert.ok(p.value.queue.some(entry=>entry.track.id===song(3).id));
 }finally{p.close();}
});

test("review: data-saver prepared audio uses a same-origin source after audio technology is enabled",async()=>{
 const p=await player({bridge:false,remoteSettings:{audioQuality:"data-saver"}});try{
  p.value.play(song(1),[song(1),song(2)]);await until(()=>p.value.status==="playing");await tick();await tick();
  await p.value.updateSettings({audioTechnology:"warmth"});await until(()=>p.value.status==="playing");
  p.media.paused=true;p.media.emit("ended");await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
  assert.equal(p.media.src,"https://sakura.example"+song(2).readyPlayback!.fallbackUrl);assert.ok(p.soundModes.includes("warmth"));assert.equal(p.enqueues.length,0);
 }finally{p.close();}
});


test("turning audio technology off replaces the routed element and preserves the listening occurrence",async()=>{
 const p=await player();try{
  const track=song();await p.value.play(track);await until(()=>p.value.status==="playing");
  await p.value.updateSettings({audioTechnology:"night"});await tick();
  const routed=p.media,address=routed.src,entry=p.value.currentEntryId,queue=p.value.queue;
  p.advance(17500);routed.emit("timeupdate");await tick();
  await p.value.updateSettings({audioTechnology:"none"});await until(()=>p.media!==routed&&p.value.status==="playing");
  assert.equal(routed.paused,true);assert.equal(routed.src,"");
  assert.equal([...routed.listeners.values()].reduce((sum,group)=>sum+group.size,0),0,"Retired media must not retain player callbacks");
  assert.equal(p.media.src,address);
  assert.equal(p.media.currentTime,17.5);assert.equal(p.media.playbackRate,1);
  assert.equal(p.value.currentEntryId,entry);assert.deepEqual(p.value.queue,queue);
  const native=p.media;routed.networkFailure();routed.emit("ended");routed.emit("pause");await tick();
  assert.equal(p.media,native);assert.equal(p.value.status,"playing");assert.equal(p.value.currentEntryId,entry);
  await p.value.updateSettings({audioTechnology:"none"});await tick();assert.equal(p.media,native,"Repeated none must reuse native media");
  assert.equal(p.disposed.length,0,"Audio route change must preserve the download manager");
 }finally{p.close();}
});

test("turning audio technology off while paused preserves pause and later resumes the native element",async()=>{
 const p=await player({bridge:false});try{
  await p.value.play(song());await until(()=>p.value.status==="playing");
  await p.value.updateSettings({audioTechnology:"night"});await tick();
  p.advance(9000);p.value.pause();await until(()=>p.value.status==="paused");const routed=p.media;
  await p.value.updateSettings({audioTechnology:"none"});await until(()=>p.media!==routed);
  assert.equal(p.value.status,"paused");assert.equal(p.media.paused,true);assert.equal(p.media.currentTime,9);
  p.value.togglePlay();await until(()=>p.value.status==="playing");assert.equal(p.media.currentTime,9);assert.equal(p.mediaHistory.length,2);
 }finally{p.close();}
});


test("choosing none during source lookup attaches the result to the fresh native element",async()=>{
 const p=await player({deferResolve:true,bridge:false,remoteSettings:{audioTechnology:"night"}});try{
  const track=song();delete track.readyPlayback;const opening=p.value.play(track);
  await until(()=>p.resolvers.length>0);const routed=p.media;
  await p.value.updateSettings({audioTechnology:"none"});await until(()=>p.media!==routed);
  p.resolve(0);await opening;await until(()=>p.value.status==="playing");
  assert.ok(p.media.src);assert.equal(p.media.paused,false);assert.equal(routed.src,"");assert.equal(routed.paused,true);
  assert.equal(p.mediaHistory.length,2);assert.equal(p.value.track?.id,track.id);assert.equal(p.media.playbackRate,1);
 }finally{p.close();}
});

test("system pause and play reuse the progressive source while hidden, including future ranges",async()=>{
 const p=await player({unsupportedMediaAction:"nexttrack"});try{
  p.value.play(song());await until(()=>p.value.status==="playing");
  const play=p.mediaActions.get("play")!,pause=p.mediaActions.get("pause")!;
  assert.ok(p.mediaActions.has("previoustrack"),"One unavailable OS action must not prevent registration of the next");
  const native=p.media,address=native.src,loads=native.loads.length,revocations=p.revocations;
  await p.visibility(true);native.currentTime=52;
  pause({action:"pause"});await until(()=>p.value.status==="paused");
  assert.equal(p.navigator.mediaSession.playbackState,"paused");
  play({action:"play"});await until(()=>p.value.status==="playing");
  assert.equal(p.navigator.mediaSession.playbackState,"playing");
  assert.equal(native.currentTime,52);assert.equal(native.src,address);assert.equal(native.loads.length,loads);
  assert.equal(p.revocations,revocations);assert.equal(p.registrations.length,1);
  assert.equal(p.mediaActions.get("play"),play);
  await p.registrations[0].ensure(524288,new AbortController().signal);
  assert.equal(p.ensured.at(-1)?.offset,524288);
 }finally{p.close();}
});

test("active native playback publishes track controls and switches songs from the hidden media session",async()=>{
 const p=await player({bridge:false,deferResolve:true,remoteSettings:{audioQuality:"data-saver"}});try{
  const first={...song(1),readyPlayback:undefined},second=song(2);
  p.value.play(first,[first,second]);await until(()=>p.resolvers.length===1);
  p.resolve(0,song(1));await until(()=>p.value.status==="playing");
  const a=p.media,firstSource=a.src,session=p.navigator.mediaSession;
  const actions=["nexttrack","pause","play","previoustrack","seekto"];
  assert.deepEqual([...session.publishedActions.get(firstSource)??[]].sort(),actions);
  await p.visibility(true);
  p.mediaActions.get("seekto")!({action:"seekto",seekTime:35});assert.equal(a.currentTime,35);
  p.mediaActions.get("previoustrack")!({action:"previoustrack"});assert.equal(a.currentTime,0);
  a.emit("waiting");await until(()=>p.value.status==="buffering");assert.equal(session.playbackState,"playing");
  p.mediaActions.get("nexttrack")!({action:"nexttrack"});
  assert.equal(a.src,second.readyPlayback!.url);assert.equal(a.paused,false);
  await until(()=>p.value.track?.id===second.id&&p.value.status==="playing");
  assert.deepEqual([...session.publishedActions.get(a.src)??[]].sort(),actions);
  p.mediaActions.get("previoustrack")!({action:"previoustrack"});
  assert.equal(a.src,firstSource,"Previous reuses the verified stream in the media callback");
  assert.equal(a.paused,false);assert.equal(a.currentTime,0);
  await until(()=>p.value.track?.id===first.id&&p.value.status==="playing");
  assert.equal(p.media,a);assert.equal(p.resolvers.length,1);
 }finally{p.close();}
});

test("a resolved unsaved next song starts in the same background ended callback",async()=>{
 const p=await player({deferResolve:true,remoteSettings:{audioQuality:"data-saver"}});try{
  const first=song(1),next={...song(2),readyPlayback:undefined};
  p.value.play(first,[first,next]);await until(()=>p.value.status==="playing"&&p.resolvers.length===1);
  p.resolve(0,song(2));await tick();await p.visibility(true);
  const a=p.media;
  // Browsers can deliver a native pause event just before the ended event.
  a.ended=true;a.paused=true;a.emit("pause");a.emit("ended");
  assert.equal(a.src,song(2).readyPlayback!.url);assert.equal(a.paused,false);
  await until(()=>p.value.track?.id===next.id&&p.value.status==="playing");
  assert.equal(p.registrations.length,1);assert.equal(p.speculative.length,0);
 }finally{p.close();}
});

test("offline continuation passes an unavailable manual pick and plays a fully cached song",async()=>{
 const p=await player({offline:true,bridge:false});try{
  const blob=new Blob(["verified offline continuation"],{type:"audio/mpeg"});
  for(const [index,requested]of [[1,true],[3,false]] as const){
   const track=song(index);p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested});
  }
  p.value.play(song(1),[song(1),song(3)]);
  p.value.addQueue(song(2));
  await until(()=>p.value.status==="playing");
  const manual=p.value.queue.find(entry=>entry.track.id===song(2).id);
  await p.visibility(true);p.media.emit("ended");
  await until(()=>p.value.track?.id===song(3).id&&p.value.status==="playing");
  assert.equal(p.value.queue.find(entry=>entry.entryId===manual?.entryId)?.priority,"manual");
  assert.ok(p.media.src.startsWith("blob:"));
  assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
  p.mediaActions.get("previoustrack")!({action:"previoustrack"});
  await until(()=>p.value.track?.id===song(1).id&&p.value.status==="playing");
  assert.ok(p.media.src.startsWith("blob:"));
  assert.equal(p.value.queue.find(entry=>entry.entryId===manual?.entryId)?.priority,"manual");
  p.mediaActions.get("nexttrack")!({action:"nexttrack"});
  await until(()=>p.value.track?.id===song(3).id&&p.value.status==="playing");
  assert.ok(p.media.src.startsWith("blob:"));
  assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
 }finally{p.close();}
});

test("a blocked background play keeps its loaded occurrence available for the next system Play",async()=>{
 const p=await player({bridge:false});try{
  const first=song(1),next=song(2);p.value.play(first,[first,next]);await until(()=>p.value.status==="playing");await p.visibility(true);
  const audio=p.media,nativePlay=audio.play.bind(audio);
  audio.play=async()=>{audio.play=nativePlay;throw new DOMException("Media activation required","NotAllowedError");};
  audio.emit("ended");await until(()=>p.value.track?.id===next.id&&p.value.status==="paused");
  const address=audio.src,loads=audio.loads.length;
  p.mediaActions.get("play")!({action:"play"});await until(()=>p.value.status==="playing");
  assert.equal(audio.src,address);assert.equal(audio.loads.length,loads);
 }finally{p.close();}
});

test("an offline stall advances to a saved song without retrying the network",async()=>{
 const p=await player({bridge:false});try{
  const first=song(1),next=song(2),blob=new Blob(["saved after the connection dropped"],{type:"audio/mpeg"});
  p.saved.set("audio:"+next.id,{track:next,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  p.value.play(first,[first,next]);await until(()=>p.value.status==="playing"&&p.objectUrls.length>0);
  await p.visibility(true);await p.connection(false);
  p.media.networkFailure();
  assert.ok(p.media.src.startsWith("blob:"),"The cached destination starts in the same background event");
  await until(()=>p.value.track?.id===next.id&&p.value.status==="playing");
  assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
 }finally{p.close();}
});

test("deep background audit: a saved file with a hung decoder advances to the next playable download",async()=>{
 const p=await player({offline:true,bridge:false});try{
  const [first,second,third]=[song(1),song(2),song(3)],blob=new Blob(["generated offline audio"],{type:"audio/mpeg"});
  for(const track of [first,second,third])p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  p.value.play(first,[first,second,third]);await until(()=>p.value.status==="playing"&&p.objectUrls.length>=3);
  await p.visibility(true);
  const a=p.media,normalPlay=a.play.bind(a);
  a.play=()=>{a.play=normalPlay;a.paused=false;return new Promise<void>(()=>{});};
  a.emit("ended");await until(()=>p.value.track?.id===second.id&&p.value.status==="buffering");
  assert.equal(await p.fireTimer(12000),true);
  await until(()=>p.value.track?.id===third.id&&p.value.status==="playing");
  assert.equal(p.requests.some(path=>path.includes("recordings/resolve")),false);
 }finally{p.close();}
});

test("deep background audit: a hidden gateway stall plays a saved successor even when the device reports online",async()=>{
 const p=await player({bridge:false});try{
  const first=song(1),next=song(2),blob=new Blob(["known complete audio"],{type:"audio/mpeg"});
  p.saved.set("audio:"+next.id,{track:next,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  p.value.play(first,[first,next]);await until(()=>p.value.status==="playing"&&p.objectUrls.length>0);
  await p.visibility(true);p.media.currentTime=23.5;p.media.networkFailure();await tick();p.media.networkFailure();
  await until(()=>p.value.track?.id===next.id&&p.value.status==="playing");
  assert.equal(p.navigator.onLine,true);assert.ok(p.media.src.startsWith("blob:"));assert.equal(await p.fireTimer(750),false);
 }finally{p.close();}
});

test("deep background audit: system Play retries a pending online recovery without waiting for a suspended timer",async()=>{
 const p=await player({bridge:false,deferResolve:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.media.currentTime=48.25;
  await p.visibility(true);p.media.networkFailure();await tick();p.media.networkFailure();
  await until(()=>p.value.status==="buffering"&&!p.media.src);
  p.mediaActions.get("play")!({action:"play"});
  await until(()=>p.resolvers.length===1);assert.equal(await p.fireTimer(750),false);
  p.resolve();await until(()=>p.value.status==="playing");await tick();assert.equal(p.media.currentTime,48.25);
 }finally{p.close();}
});

test("deep background audit: extra system Play during queue refill never restarts the completed song",async()=>{
 const p=await player({bridge:false,autoplay:true,deferSmartQueue:true});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);
  await p.visibility(true);const a=p.media;a.currentTime=180;a.emit("ended");
  await until(()=>p.value.status==="buffering");p.mediaActions.get("play")!({action:"play"});
  assert.equal(a.ended,true);assert.equal(a.paused,true);
  p.resolveSmart([],0);await until(()=>p.smartRequests.length===2);
  p.resolveSmart([song(2)],1);
  await until(()=>p.value.track?.id===song(2).id&&p.value.status==="playing");
 }finally{p.close();}
});

for(const action of ["scrub","previous"] as const)test(`deep background audit: ${action} during a finished song's queue refill leaves a resumable selected song`,async()=>{
 const p=await player({bridge:false,autoplay:true,deferSmartQueue:true,recordListening:true,clock:true});try{
  p.value.play(song(1));await until(()=>p.value.status==="playing"&&p.smartRequests.length===1);
  await p.visibility(true);p.advance(1500);p.media.emit("timeupdate");p.media.currentTime=180;p.media.emit("ended");
  await until(()=>p.value.status==="buffering");
  const position=action==="scrub"?62500:0;
  if(action==="scrub")p.value.seek(position);
  else p.mediaActions.get("previoustrack")!({action:"previoustrack"});
  p.resolveSmart([song(2)],0);await tick();
  assert.equal(p.value.status,"paused");assert.equal(p.value.positionMs,position);assert.equal(p.value.track?.id,song(1).id);
  // The native element clears ended when the completed song is seeked back.
  p.media.ended=false;p.mediaActions.get("play")!({action:"play"});
  await until(()=>p.value.status==="playing");
  assert.equal(p.media.currentTime,position/1000);
  p.advance(1500);p.value.pause();await tick();
  assert.equal(new Set(p.delivered.map(item=>item.eventId)).size,2);
 }finally{p.close();}
});

test("deep background audit: a native pause before metadata leaves the source paused and the seek intact",async()=>{
 const p=await player({bridge:false,deferMetadata:true});try{
  p.value.play(song());await until(()=>p.value.status==="playing");p.value.seek(35000);
  p.media.emit("waiting");await until(()=>p.value.status==="buffering");p.media.pause();
  await until(()=>p.value.status==="paused");assert.equal(p.value.positionMs,35000);
  p.mediaActions.get("play")!({action:"play"});p.media.metadata();await until(()=>p.value.status==="playing");
  assert.equal(p.media.currentTime,35);
 }finally{p.close();}
});

test("deep background audit: an undecodable local copy can stream the same recording online without deleting the download",async()=>{
 const p=await player({bridge:false,deferResolve:true});try{
  const track=song(),blob=new Blob(["unplayable private cache bytes"],{type:"audio/mpeg"});
  p.saved.set("audio:"+track.id,{track,blob,sha256:"a".repeat(64),sizeBytes:blob.size,savedAt:Date.now(),requested:true});
  p.value.play(track);await until(()=>p.value.status==="playing");p.media.currentTime=26;p.media.networkFailure(3);
  await until(()=>p.value.status==="buffering");assert.equal(await p.fireTimer(750),true);
  await until(()=>p.resolvers.length===1);p.resolve();await until(()=>p.value.status==="playing");await tick();
  assert.ok(!p.media.src.startsWith("blob:"));assert.equal(p.media.currentTime,26);
  assert.equal((p.saved.get("audio:"+track.id) as {blob:Blob}).blob,blob);
 }finally{p.close();}
});
