"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { signOut } from "next-auth/react";
import { musicTrack, type Account, type DownloadEntry, type MusicTrack, type PlaybackStatus, type PlayerModal, type QueueEntry, type UserSettings } from "./types";
import { requestJson, userIssue, userMessage, UserFacingError, responseIssue, type ErrorContext, type UserIssue } from "./errors";
import type {ResolveRecordingResult} from "../server/contracts";
import {readPreferenceDraft,writePreferenceDraft,settingsFields,fullSettings,cachedPreferences,unacknowledgedPreferences,rebasePreferences,preferenceRevision,preferenceFieldRevisions,createPreferenceIntents,mergePreferenceIntents,acknowledgePreferenceIntents,type PreferenceIntent,type PreferenceDraft} from "./preferences";
import {readFavoriteDraft,writeFavoriteDraft,favoriteOverlay,acknowledgeFavorite,acknowledgeFavoriteDraft,mergeFavoriteIntents,createFavoriteIntent,mergeFavoriteRevisions,type FavoriteIntent} from "./favorites";
import {readFavoriteDeliveries,writeFavoriteDelivery,clearFavoriteDelivery} from "./favoriteDelivery";
import {validPreferenceReceipt} from "./preferenceReceipt";
import {DurableDownloadManager} from "./downloadEngine";
import {SharedFlight} from "./sharedFlight";
import {DownloadSnapshots} from "./downloadSnapshots";
import {MusicViewProvider,musicActions,musicView,type MusicActions,type MusicView} from "./musicView";
import {NextOccurrencePlanner,AutoplayRetryGate} from "./nextOccurrence";
import {indexRecordingBatch} from "./recordingIndexBatch";
import {AccountReadCoordinator} from "./accountReadCoordinator";
import {beginClientJourney,finishClientJourney} from "./clientPerformance";
import {partialPlaybackUrl,revokePartialPlayback,revokePartialPlaybackUrl} from "./partialPlayback";
import {ListeningSync,deviceIdentity} from "./listeningSync";
import {sessionState,type ListeningSession} from "./sessionState";
import {MediaAudioEngine} from "../audio/engine";
import {audioTechnology,type AudioTechnology} from "../audio/presets";
import {readyPlaybackFor} from "./playbackSource";
import {boundedSeekPosition} from "./seekPosition";
import {PlaybackProgressStore} from "./playbackProgress";
import {prefetchLyrics,prefetchPreferredReadings} from "../player/useLyrics";
import {warmResourceArtwork} from "../player/offlineArtwork";
import {waitForRecording} from "./recordingJob";
import { clearResources, invalidateResources } from "./resources";
import {FEED_DEFAULTS} from "./feedPreferences";
import {planLocalQueue,type ListeningEvidence,type TasteFeedback} from "../recommendations/personalization";
import {audibleIncrement,listeningOutcome} from "./listeningEvidence";
import {smartContinuation} from "./smartQueue";
import {appendAutoplay,needsAutoplay} from "./autoplay";
import {tasteStamp,tasteTargetKey,retainedFeedback} from "./tasteOrdering";
import { appendManual, clearUpcoming, moveUpcoming, reorderUpcoming, upcomingQueue } from "./listeningQueue";
import { clearListeningOutbox, deliverListen, drainListen, queueListen, lastAccount, localRead, localWrite, rememberAccount, forgetActiveAccount, savedAudioMetadata, validOfflineAudio, type ListenChunk, type OfflineAudio } from "./offline";
export type { MusicTrack, DownloadEntry, QueueEntry } from "./types";
export interface SmartQueueOptions {scope?:"all"|"liked"|"downloads"|"collection";tracks?:MusicTrack[];append?:boolean}
export interface ArtistChoiceEditGuard {artistChoiceVersion:string}
export interface PreparedPlaybackAudio {track:MusicTrack;recordingId:string;url:string;fallbackUrl?:string;progressive:boolean;sizeBytes?:number;release:()=>void}
interface LocalTasteEvidence {history:ListeningEvidence[];feedback:TasteFeedback[]}
interface FavoriteStateSnapshot {favoriteStates:Record<string,{liked:boolean;revision:number}>}
export interface MusicState {
 account:Account|null;booting:boolean;offline:boolean;settings:UserSettings;artistChoiceVersion:string;updateSettings:(patch:Partial<UserSettings>,guard?:ArtistChoiceEditGuard)=>Promise<void>;
 track:MusicTrack|null;status:PlaybackStatus;error:string|null;positionMs:number;durationMs:number;queue:QueueEntry[];currentEntryId:string|null;
 preparingTrack?:MusicTrack|null;
 getPlaybackChoiceVersion?:()=>number;
 getPlaybackPosition?:()=>number;
 // Subscribe with usePlaybackProgress when rendering a timeline or lyrics.
 playbackProgress?:PlaybackProgressStore;
 play:(track:MusicTrack,list?:MusicTrack[],source?:{context:string;contextId?:string})=>void;playQueueEntry:(entryId:string)=>void;togglePlay:()=>void;pause:()=>void;next:()=>void;previous:()=>void;seek:(ms:number)=>void;
 addQueue:(track:MusicTrack)=>void;removeQueue:(entryId:string)=>void;moveQueue:(entryId:string,delta:number)=>void;reorderQueue:(entryId:string,beforeId:string|null)=>void;clearQueue:()=>void;
 smartQueue:(options?:SmartQueueOptions)=>Promise<void>;smartQueueBusy:boolean;
 parkedPicks:QueueEntry[];restoreParkedPicks:()=>void;
 shuffle:boolean;setShuffle:(on:boolean)=>void;repeat:"off"|"one"|"all";setRepeat:(mode:"off"|"one"|"all")=>void;volume:number;setVolume:(volume:number)=>void;
 liked:Set<string>;toggleLike:(track:MusicTrack)=>Promise<void>;downloads:Record<string,DownloadEntry>;requestDownload:(track:MusicTrack)=>void;cancelDownload:(id:string)=>void;pauseDownload:(id:string)=>void;resumeDownload:(id:string)=>void;removeDownload:(id:string)=>Promise<boolean>;effectiveId:(track:MusicTrack)=>string;ensureRecording:(track:MusicTrack)=>Promise<MusicTrack>;
 preparePlaybackAudio:(track:MusicTrack,signal:AbortSignal,options?:{complete?:boolean})=>Promise<PreparedPlaybackAudio>;
 modal:PlayerModal;shareTrack:MusicTrack|null;openModal:(modal:PlayerModal,subject?:MusicTrack)=>void;closeModal:()=>void;notify:(message:string)=>void;toast:string;notice:{issue:UserIssue;retry?:()=>void}|null;reportError:(error:unknown,context?:ErrorContext,retry?:()=>void)=>void;dismissNotice:()=>void;retryConnection:()=>void;logout:()=>Promise<void>;sleepMinutes:number|null;setSleepTimer:(minutes:number|null)=>void;
}
const DEFAULT_SETTINGS:UserSettings={theme:"system",audioQuality:"high",audioTechnology:"none",japaneseReading:true,lyricReading:true,privateSession:false,...FEED_DEFAULTS,reducedMotion:false,openingAnimation:1,bloomPerformance:"auto",seedArtists:[],seedGenres:[],onboarded:false,timeZone:"Africa/Lagos",explicitContent:true,volume:.8,shuffle:false,repeat:"off",previewVolume:.8,previewLoop:true,sleepTimerMinutes:15};
const Context=createContext<MusicState|null>(null);
const ProgressContext=createContext<PlaybackProgressStore|null>(null);
export function useMusic(){const value=useContext(Context);if(!value)throw new Error("MusicProvider is required.");return value;}
export function usePlaybackProgressStore(){const store=useContext(ProgressContext);if(!store)throw new Error("MusicProvider playback progress is required.");return store;}
export function usePlaybackProgress(){const store=usePlaybackProgressStore();return useSyncExternalStore(store.subscribe,store.getSnapshot,store.getServerSnapshot);}
interface Resolved {track:MusicTrack;url:string;assetId:string;sizeBytes:number;resolvedAt:number;fallbackUrl?:string;sha256?:string;mimeType?:string}
interface PlaybackRecovery {token:number;entryId:string;accountId:string;attempt:number;timer?:ReturnType<typeof setTimeout>;resume:(immediate?:boolean)=>void}
interface ActivePlaybackSource {token:number;fallbackUrl:string|undefined;used:boolean;recoveryAttempt:number;recoveryPositionMs:number;skipDeviceAudio:boolean;progressive:boolean;transport:number;release?:()=>void}
interface QueueStream {accountId:string;entryId:string;controller:AbortController;source?:Resolved}
interface PreparedQueueAudio {accountId:string;track:MusicTrack;url:string;fallbackUrl?:string;release?:()=>void}
const MAX_PLAYBACK_RECOVERIES=3;
const MAX_AUTOMATIC_FAILURES=8;
const aliasKey=(t:MusicTrack)=>t.reference.provider+":"+(t.reference.scope||"")+":"+t.reference.id;
const isUuid=(id:string)=>/^[a-f0-9-]{36}$/i.test(id);

export function MusicProvider({children}:{children:ReactNode}){
 const snapshots=useRef<DownloadSnapshots|null>(null);if(!snapshots.current)snapshots.current=new DownloadSnapshots();const downloadStore=snapshots.current;
 const [aliasesRevision,setAliasesRevision]=useState(0);
 const liveActions=useRef<MusicState|null>(null),stableActions=useRef<MusicActions|null>(null),stableView=useRef<MusicView|null>(null);
 const nextPlan=useRef(new NextOccurrencePlanner()),autoplayRetry=useRef(new AutoplayRetryGate());
 const primeControllers=useRef(new Map<string,AbortController>()),smartController=useRef<AbortController|null>(null);
 const passiveReads=useRef<{accountId:string;coordinator:AccountReadCoordinator}|null>(null);
 const [account,setAccount]=useState<Account|null>(null);const [booting,setBooting]=useState(true);const [offline,setOffline]=useState(false);const [settings,setSettings]=useState<UserSettings>(DEFAULT_SETTINGS);
 const [track,setTrack]=useState<MusicTrack|null>(null);const [status,setStatus]=useState<PlaybackStatus>("idle");const [error,setError]=useState<string|null>(null);
 const progress=useRef<PlaybackProgressStore|null>(null);if(progress.current===null)progress.current=new PlaybackProgressStore();const progressStore=progress.current,setPosition=progressStore.setPosition,setDuration=progressStore.setDuration;
 const [queue,setQueue]=useState<QueueEntry[]>([]);const [currentEntryId,setCurrentEntryId]=useState<string|null>(null);const [shuffle,setShuffleState]=useState(false);const [repeat,setRepeatState]=useState<"off"|"one"|"all">("off");const [volume,setVolumeState]=useState(.8);
 const [liked,setLiked]=useState<Set<string>>(new Set());const [downloads,setDownloads]=useState<Record<string,DownloadEntry>>({});const [modal,setModal]=useState<PlayerModal>(null);const [shareTrack,setShareTrack]=useState<MusicTrack|null>(null);const [toast,setToast]=useState("");const [sleepMinutes,setSleepMinutes]=useState<number|null>(null);
 const [notice,setNotice]=useState<{issue:UserIssue;retry?:()=>void}|null>(null);const [connectionVersion,setConnectionVersion]=useState(0);
 const [artistChoiceVersion,setArtistChoiceVersion]=useState("");
 const [smartQueueBusy,setSmartQueueBusy]=useState(false);const smartQueueRequest=useRef(0);const smartQueuePending=useRef(false);
 const [parkedPicks,setParkedPicks]=useState<QueueEntry[]>([]);const parked=useRef<QueueEntry[]>([]);const parkedWrites=useRef(Promise.resolve());
 const [preparingTrack,setPreparingTrack]=useState<MusicTrack|null>(null);const pendingHandoff=useRef<AbortController|null>(null);
 const lastFeedbackClearAt=useRef<string|null>(null);const removedFeedback=useRef(new Map<string,string>());
 const lastTasteClearAt=useRef<string|null>(null);const tasteVersion=useRef(0);const tasteSync=useRef<Promise<void>|null>(null);
 const tasteEvidence=useRef<LocalTasteEvidence>({history:[],feedback:[]});const tasteWrite=useRef(Promise.resolve());
 const preferenceBaseRevisions=useRef<Record<string,number>>({}),serverPreferenceFieldRevisions=useRef<Record<string,number>>({});
 const preferenceBase=useRef<Partial<UserSettings>>({}),serverPreferences=useRef<Partial<UserSettings>>({}),serverPreferenceRevision=useRef<number|undefined>(undefined);
 const pendingPreferences=useRef<Partial<UserSettings>>({});const pendingPreferenceOperations=useRef<Record<string,PreferenceIntent>>({});const settingsQueue=useRef<Promise<void>>(Promise.resolve());const settingsVersion=useRef(0);
 const pendingFavorites=useRef<Record<string,FavoriteIntent>>({});const favoriteRevisions=useRef<Record<string,number>>({});const favoritesQueue=useRef<Promise<void>>(Promise.resolve());
 const favoriteStages=useRef(new Set<string>());
 const favoriteDeliveries=useRef<Record<string,FavoriteIntent>>({});
 const companionQueue=useRef(new Map<string,{owner:string;track:MusicTrack}>()),companionJobs=useRef(new Map<string,AbortController>());
 const autoplayRequest=useRef<Promise<void>|null>(null);const autoplayRun=useRef(0);const repeatAnchorEntry=useRef<string|null>(null);
 const failedAutomatic=useRef(new Map<string,number>());const automaticPlaybackEntry=useRef<string|null>(null);const automaticFailures=useRef(0);
 const preparedQueueAudio=useRef(new Map<string,PreparedQueueAudio>());
 const nextStream=useRef<QueueStream|null>(null);const continuationRef=useRef<()=>void>(()=>{});
 const audioRemovalVersion=useRef(new Map<string,number>());
 const lyricTimingOwner=useRef<{recordingId:string;entryId:string|null}|null>(null);
 useEffect(()=>{const timing=(event:Event)=>{const detail=(event as CustomEvent<{recordingId?:string;entryId?:string|null;active?:boolean}>).detail;lyricTimingOwner.current=detail?.active&&typeof detail.recordingId==="string"?{recordingId:detail.recordingId,entryId:detail.entryId||null}:null;};window.addEventListener("sakura-lyric-timing",timing);return()=>window.removeEventListener("sakura-lyric-timing",timing);},[]);
 const activeAccountId=useRef<string|null>(null);const accountGeneration=useRef(0);const accountRequests=useRef(new Set<AbortController>());
 const audio=useRef<HTMLAudioElement|null>(null);const generation=useRef(0);const resolveController=useRef<AbortController|null>(null);const aliases=useRef<Record<string,string>>({});const readySources=useRef(new Map<string,Resolved>());const likeJobs=useRef(new Set<string>());const toastTimer=useRef<ReturnType<typeof setTimeout>|null>(null);const sleepTimer=useRef<ReturnType<typeof setTimeout>|null>(null);
 const audioEngine=useRef<MediaAudioEngine|null>(null);
 const resetNativeMedia=useRef<()=>void>(()=>{});
 const pendingMediaRestore=useRef<{token:number;address:string;positionMs:number}|null>(null);
 const mediaActions=useRef<Partial<Record<MediaSessionAction,MediaSessionActionHandler>>>({});
 const dispatchSystemMediaAction=useRef<MediaSessionActionHandler>(details=>mediaActions.current[details.action]?.(details));
 const listeningSync=useRef<ListeningSync|null>(null);const restoredPosition=useRef(0);const sleepUntil=useRef<number|null>(null);const lastSnapshot=useRef(0);const logoutJob=useRef<Promise<void>|null>(null);const removeJobs=useRef(new Map<string,Promise<boolean>>());const likedRef=useRef(new Set<string>());const favoriteVersion=useRef(0);const downloadSnapshot=useRef<Record<string,DownloadEntry>>({});const requestedDownloads=useRef(new Map<string,Promise<void>>());const downloadManager=useRef<{accountId:string;manager:DurableDownloadManager;hydrated:Promise<void>}|null>(null);const sourceFlights=useRef(new SharedFlight<Resolved>());const indexFlights=useRef(new SharedFlight<MusicTrack>());
 const playbackChoiceVersion=useRef(0);const pendingQueueAdvance=useRef<number|null>(null);const nativeSound=useRef({muted:false,volume:.8});
 const runtime=useRef({account,track,status,queue,currentEntryId,shuffle,repeat,settings,volume});const audible=useRef({eventId:"",sequence:0,ms:0,totalMs:0,terminal:false,last:0,media:0,context:"direct",contextId:null as string|null});const nextRef=useRef<()=>void>(()=>{});const activeSource=useRef<ActivePlaybackSource|null>(null);const playbackWatchdog=useRef<{arm:()=>void;clear:()=>void}>({arm:()=>{},clear:()=>{}});const playbackRecovery=useRef<PlaybackRecovery|null>(null);const playbackFallback=useRef<()=>boolean>(()=>false);
 const unflushedAudio=useRef<{eventId:string;slices:{start:number;end:number;ms:number}[]}>({eventId:"",slices:[]});
 useEffect(()=>{runtime.current={account,track,status,queue,currentEntryId,shuffle,repeat,settings,volume};},[account,track,status,queue,currentEntryId,shuffle,repeat,settings,volume]);
 useEffect(()=>{
  function cleared(event:Event){const detail=(event as CustomEvent<{accountId?:string;scope?:string;period?:"week"|"month"|"all";cutoff?:string;tasteFeedback?:TasteFeedback[];feedbackAuthoritative?:boolean}>).detail,owner=activeAccountId.current;if(!owner||detail?.accountId!==owner)return;passiveReads.current?.coordinator.invalidate();const scope=detail.scope||"history";
   if(scope==="history"||scope==="all"){
    void downloadManager.current?.manager.releasePreparationPins().catch(()=>{});
    const cutoff=detail.cutoff||new Date().toISOString(),stamp=tasteStamp(cutoff),known=tasteStamp(lastTasteClearAt.current);
    // Receipts may arrive twice or out of order. Their erasure still applies to
    // queued events, but only a new receipt may restart current measurement.
    if(stamp&&(!known||stamp>known)){restartListeningAfterClear(Date.parse(cutoff));tasteEvidence.current.history=[];lastTasteClearAt.current=cutoff;void localWrite(owner,"personalization-clear-marker",cutoff).catch(()=>{});}
    void clearListeningOutbox(owner,detail.period||"all",detail.cutoff?Date.parse(detail.cutoff):Date.now()).catch(error=>reportError(error,"save"));
   }
   if(scope==="feedback"||scope==="all"){
    const cutoff=tasteStamp(detail.cutoff);
    if(cutoff&&lastFeedbackClearAt.current&&cutoff<lastFeedbackClearAt.current){/* A newer clear has already supplied this account's remaining choices. */}
    else if(detail.feedbackAuthoritative&&Array.isArray(detail.tasteFeedback)){
     const remaining=detail.tasteFeedback.map(item=>({target:item.target,targetId:item.targetId,kind:item.kind,expiresAt:item.expiresAt??null,updatedAt:item.updatedAt}));
     tasteEvidence.current.feedback=cutoff?retainedFeedback(tasteEvidence.current.feedback,remaining,cutoff,removedFeedback.current):remaining;
    }else if((detail.period||"all")==="all")tasteEvidence.current.feedback=[];
    if(cutoff&&(!lastFeedbackClearAt.current||cutoff>lastFeedbackClearAt.current))lastFeedbackClearAt.current=cutoff;
    // Older responses cannot identify which choices a partial clear removed.
    // Keep known exclusions until an authoritative reply supplies the remainder.
   }tasteVersion.current++;saveTasteEvidence(owner);smartController.current?.abort();smartQueueRequest.current++;smartQueuePending.current=false;setSmartQueueBusy(false);if(scope==="history"||scope==="all")invalidateResources(owner,"/api/v2/",true);else invalidateRecommendationResources(owner);
  }
  function tasteChanged(event:Event){
   const detail=(event as CustomEvent<{accountId?:string;feedback?:TasteFeedback;recordingId?:string;removedTargetId?:string;target?:"recording"|"artist";authoritative?:boolean;mutationAt?:string}>).detail,owner=activeAccountId.current;if(!owner||detail?.accountId!==owner)return;
   if(!detail.authoritative&&(detail.feedback||detail.removedTargetId)){
    const target:Pick<TasteFeedback,"target"|"targetId">=detail.feedback||{target:detail.target||"recording",targetId:detail.removedTargetId!},key=tasteTargetKey(target),stamp=tasteStamp(detail.feedback?.updatedAt||detail.mutationAt),prior=tasteEvidence.current.feedback.find(item=>tasteTargetKey(item)===key),known=[tasteStamp(prior?.updatedAt),removedFeedback.current.get(key)].filter((value):value is string=>!!value).sort().at(-1);
    if(stamp&&(stamp<=(lastFeedbackClearAt.current||"")||stamp<(known||""))||!stamp&&lastFeedbackClearAt.current)return;
    if(detail.removedTargetId&&stamp)removedFeedback.current.set(key,stamp);
   }
   // An in-flight taste observation can carry a newer history erasure. Its
   // reducer preserves concurrent feedback edits; do not discard that erasure.
   if(!tasteSync.current)passiveReads.current?.coordinator.invalidate("/api/v2/taste");smartController.current?.abort();smartQueueRequest.current++;smartQueuePending.current=false;setSmartQueueBusy(false);if(detail.authoritative)return;tasteVersion.current++;
   if(detail.removedTargetId){tasteEvidence.current.feedback=tasteEvidence.current.feedback.filter(item=>item.targetId!==detail.removedTargetId||item.target!==(detail.target||"recording"));saveTasteEvidence(owner);}
   else if(detail.feedback){const feedback=detail.feedback;tasteEvidence.current.feedback=[feedback,...tasteEvidence.current.feedback.filter(item=>item.target!==feedback.target||item.targetId!==feedback.targetId)];saveTasteEvidence(owner);}
   else{const version=tasteVersion.current;void localRead<{data?:{feedback?:TasteFeedback[]}}>(owner,"resource:/api/v2/taste").then(saved=>{if(activeAccountId.current===owner&&version===tasteVersion.current&&saved?.data?.feedback){tasteEvidence.current.feedback=saved.data.feedback;saveTasteEvidence(owner);}}).catch(()=>{});}
  }
  function listeningErased(event:Event){const detail=(event as CustomEvent<{accountId?:string;scope?:string}>).detail,owner=activeAccountId.current;if(owner&&detail?.accountId===owner&&detail.scope!=="feedback")void downloadManager.current?.manager.releasePreparationPins().catch(()=>{});}
  window.addEventListener("sakura-personalization-cleared",cleared);window.addEventListener("sakura-listening-erased",listeningErased);window.addEventListener("sakura-taste-updated",tasteChanged);return()=>{window.removeEventListener("sakura-personalization-cleared",cleared);window.removeEventListener("sakura-listening-erased",listeningErased);window.removeEventListener("sakura-taste-updated",tasteChanged);};
 // Active-account checks protect asynchronous events and browser writes.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[]);
 function notify(message:string){if(account&&activeAccountId.current!==account.id)return;if(toastTimer.current)clearTimeout(toastTimer.current);setToast(message);toastTimer.current=setTimeout(()=>setToast(""),4000);}
 function cancelPlaybackRecovery(){const pending=playbackRecovery.current;if(pending?.timer)clearTimeout(pending.timer);playbackRecovery.current=null;}
 /** Error events can replace media before its original Play promise rejects. Only the current transport owns that outcome. */
 async function playAttachedAudio(source:ActivePlaybackSource){
  const a=audio.current;if(!a)return;
  const address=a.src,transport=++source.transport;
  // Sakura has no variable-speed playback. Keep the recording's original pitch
  // through source recovery and browser media-session interruptions.
  a.defaultPlaybackRate=1;a.playbackRate=1;a.preservesPitch=true;
  void audioEngine.current?.resume().catch(()=>{});
  try{await a.play();}catch(error){
   if(activeSource.current!==source||source.token!==generation.current||source.transport!==transport||audio.current!==a||a.src!==address)return;
   throw error;
  }
 }
 /** A media request can expire while its durable download is still retrying. Reopen it without stopping that job. */
 function recoverPlayback(attempt:number,skipDeviceAudio=false){
  if(expireSleep())return true;const r=runtime.current,a=audio.current,entry=r.queue.find(item=>item.entryId===r.currentEntryId);
  if(playbackRecovery.current)return true;
  if(attempt>=MAX_PLAYBACK_RECOVERIES||!r.account||!r.track||!a||!a.src&&r.status!=="resolving"&&r.status!=="buffering"&&attempt===0||!entry||!["resolving","buffering","playing"].includes(r.status))return false;
  const position=playbackPosition();collectAudible();restoredPosition.current=position;setPosition(position);readySources.current.delete(effectiveId(r.track));
  const token=++generation.current;resolveController.current?.abort();playbackWatchdog.current.clear();activeSource.current?.release?.();activeSource.current=null;
  const pending:PlaybackRecovery={token,entryId:entry.entryId,accountId:r.account.id,attempt:attempt+1,resume:()=>{}};playbackRecovery.current=pending;
  runtime.current.status="buffering";setStatus("buffering");setError(null);a.pause();a.removeAttribute("src");a.load();
  const restart=()=>{
   pending.timer=undefined;
   if(playbackRecovery.current!==pending||token!==generation.current||activeAccountId.current!==pending.accountId||runtime.current.currentEntryId!==pending.entryId||runtime.current.status!=="buffering"||navigator.onLine===false)return;
   const current=runtime.current.queue.find(item=>item.entryId===pending.entryId);
   if(!current){cancelPlaybackRecovery();return;}
   void startAttachedEntry(current,restoredPosition.current,pending.attempt,undefined,false,skipDeviceAudio);
  };
  pending.resume=(immediate=false)=>{
   if(playbackRecovery.current!==pending||navigator.onLine===false)return;
   if(immediate){if(pending.timer)clearTimeout(pending.timer);restart();}
   else if(!pending.timer)pending.timer=setTimeout(restart,750*2**attempt);
  };
  pending.resume();return true;
 }
 function applyAudioTechnology(mode:AudioTechnology):Promise<void>{
  // A MediaElementAudioSourceNode permanently captures its element. A dry
  // branch still runs through Web Audio; none needs a fresh native element.
  if(mode==="none"&&audioEngine.current?.initialized)resetNativeMedia.current();
  const a=audio.current,engine=audioEngine.current;if(!a||!engine||!engine.initialized&&document.visibilityState==="hidden")return Promise.resolve();
  const address=a.src;
  if(address&&(mode!=="none"||engine.initialized||engine.requiresVolumeGraph)&&!address.startsWith("blob:")&&new URL(address,location.href).origin!==location.origin){
   const source=activeSource.current,fallback=source?.fallbackUrl;
   if(!fallback||new URL(fallback,location.href).origin!==location.origin)return Promise.reject(new Error("This song needs a compatible audio source to use this sound. Try another song."));
   collectAudible();const position=playbackPosition()/1000,wasPlaying=!a.paused,token=generation.current;restoredPosition.current=position*1000;
   a.pause();attachPlaybackSource(a,fallback,token);if(source)source.used=true;
   if(runtime.current.track){runtime.current.track={...runtime.current.track,audioUrl:fallback};setTrack(runtime.current.track);}
   const applied=engine.setMode(mode).catch(error=>{if(audioEngine.current===engine)throw error;});if(wasPlaying)void a.play().catch(()=>notify("Tap play to continue with this sound."));return applied;
  }
  return engine.setMode(mode).catch(error=>{if(audioEngine.current===engine)throw error;});
 }
 useEffect(()=>{if(audioEngine.current?.initialized)void applyAudioTechnology(audioTechnology(settings.audioTechnology)).catch(error=>notify(error instanceof Error?error.message:"This sound could not be enabled."));
 // The controller is initialized only by an explicit listening gesture.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[settings.audioTechnology]);
 function reportError(error:unknown,context:ErrorContext="page",retry?:()=>void){if(account&&activeAccountId.current!==account.id)return;setToast("");setNotice({issue:userIssue(error,context),retry});}
 function reportSyncError(error:unknown,retry?:()=>void){if(error instanceof Error&&error.name==="AbortError")return;if(["connection","offline","busy"].includes(userIssue(error,"save").kind))return;reportError(error,"save",retry);}
 function switchAccount(user:Account|null){if(activeAccountId.current===(user?.id||null))return;pendingHandoff.current?.abort();pendingHandoff.current=null;setPreparingTrack(null);clearPreparedQueueAudio();autoplayRequest.current=null;repeatAnchorEntry.current=null;failedAutomatic.current.clear();automaticFailures.current=0;automaticPlaybackEntry.current=null;favoriteStages.current.clear();favoriteDeliveries.current={};companionQueue.current.clear();companionJobs.current.clear();lyricTimingOwner.current=null;cancelPlaybackRecovery();saveListening(false);flushListen(false,true);listeningSync.current?.stop();listeningSync.current=null;if(sleepTimer.current)clearTimeout(sleepTimer.current);sleepUntil.current=null;setSleepMinutes(null);restoredPosition.current=0;const initial={...DEFAULT_SETTINGS,...(user?cachedPreferences(user.id):{})};const old=activeAccountId.current;passiveReads.current?.coordinator.dispose();passiveReads.current=null;activeAccountId.current=user?.id||null;accountGeneration.current++;generation.current++;settingsVersion.current++;smartQueueRequest.current++;smartQueuePending.current=false;setSmartQueueBusy(false);tasteEvidence.current={history:[],feedback:[]};tasteVersion.current++;tasteSync.current=null;lastTasteClearAt.current=null;lastFeedbackClearAt.current=null;removedFeedback.current.clear();parked.current=[];setParkedPicks([]);resolveController.current?.abort();for(const controller of accountRequests.current)controller.abort();accountRequests.current.clear();downloadManager.current?.manager.dispose();downloadManager.current=null;downloadSnapshot.current={};downloadStore.clear();smartController.current?.abort();nextPlan.current.clear();autoplayRetry.current.clear();requestedDownloads.current.clear();sourceFlights.current.clear();indexFlights.current.clear();revokePartialPlayback();likeJobs.current.clear();pendingFavorites.current={};favoriteRevisions.current={};favoritesQueue.current=Promise.resolve();pendingPreferences.current={};pendingPreferenceOperations.current={};preferenceBase.current={};serverPreferences.current={};serverPreferenceRevision.current=undefined;preferenceBaseRevisions.current={};serverPreferenceFieldRevisions.current={};settingsQueue.current=Promise.resolve();if(old)clearResources(old);readySources.current.clear();aliases.current={};setAliasesRevision(version=>version+1);activeSource.current?.release?.();activeSource.current=null;playbackWatchdog.current.clear();audio.current?.pause();if(audio.current)audio.current.src="";runtime.current={...runtime.current,account:user,track:null,status:"idle",queue:[],currentEntryId:null,settings:initial,volume:initial.volume??.8,shuffle:initial.shuffle??false,repeat:initial.repeat??"off"};audible.current={eventId:"",sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:0,context:"direct",contextId:null as string|null};setTrack(null);setQueue([]);setCurrentEntryId(null);setPosition(0);setDuration(0);setStatus("idle");setDownloads({});likedRef.current=new Set();favoriteVersion.current++;setLiked(new Set());setSettings(initial);setVolumeState(initial.volume??.8);setShuffleState(initial.shuffle??false);setRepeatState(initial.repeat??"off");if(audioEngine.current)audioEngine.current.setVolume(initial.volume??.8);else if(audio.current)audio.current.volume=initial.volume??.8;setModal(null);setNotice(null);setToast("");setArtistChoiceVersion(artistChoiceKey(initial));}
 function accountReadCoordinator(accountId:string){
  if(passiveReads.current?.accountId!==accountId){passiveReads.current?.coordinator.dispose();passiveReads.current={accountId,coordinator:new AccountReadCoordinator(accountId)};}
  return passiveReads.current.coordinator;
 }
 function invalidateAccountRead(path:string){
  const coordinator=passiveReads.current?.coordinator;if(!coordinator)return;
  if(path.startsWith("/api/v2/settings"))coordinator.invalidate("/api/v2/settings");
  else if(path.startsWith("/api/v2/library"))coordinator.invalidate("/api/v2/library/state");
  else if(path.startsWith("/api/v2/taste")||path.startsWith("/api/v2/history")||path.startsWith("/api/v2/personalization"))coordinator.invalidate("/api/v2/");
  else if(path.startsWith("/api/v2/listening-session"))coordinator.invalidate("/api/v2/listening-session");
 }
 async function accountJson<T=Record<string,unknown>>(path:string,init:RequestInit={},context:ErrorContext="save",expectedAccount=activeAccountId.current){
  if(!expectedAccount)throw new UserFacingError(responseIssue(401,null));if(expectedAccount!==activeAccountId.current)throw new DOMException("Account changed","AbortError");
  const epoch=accountGeneration.current,controller=new AbortController(),cancel=()=>controller.abort(init.signal?.reason);
  if(init.signal?.aborted)cancel();else init.signal?.addEventListener("abort",cancel,{once:true});accountRequests.current.add(controller);
  try{
   const read=(init.method||"GET").toUpperCase()==="GET",headers=new Headers(init.headers);
   if(path==="/api/v2/taste"&&read)headers.set("X-Sakura-Sync","1");
   if(!read)invalidateAccountRead(path);
   const load=(signal:AbortSignal)=>requestJson<T>(path,{...init,headers,signal},{context,accountId:expectedAccount});
   const value=read?await accountReadCoordinator(expectedAccount).read(path,load,{signal:controller.signal}):await load(controller.signal);
   if(epoch!==accountGeneration.current||expectedAccount!==activeAccountId.current)throw new DOMException("Account changed","AbortError");
   if(!read)invalidateAccountRead(path);return value;
  }finally{init.signal?.removeEventListener("abort",cancel);accountRequests.current.delete(controller);}
 }
 function preferenceOperationPatch(){return Object.fromEntries(Object.entries(pendingPreferenceOperations.current).map(([field,intent])=>[field,intent.value])) as Partial<UserSettings>;}
 function preferenceSyncMetadata(){return {serverRevision:serverPreferenceRevision.current,serverSettings:serverPreferences.current,baseSettings:preferenceBase.current,serverFieldRevisions:serverPreferenceFieldRevisions.current,baseFieldRevisions:preferenceBaseRevisions.current,pendingOperations:pendingPreferenceOperations.current};}
 function artistChoiceKey(value=runtime.current.settings){return JSON.stringify([accountGeneration.current,serverPreferenceFieldRevisions.current.seedArtists||0,serverPreferenceFieldRevisions.current.seedArtistSelections||0,value.seedArtists,value.seedArtistSelections||[]]);}
 function restorePreferenceMetadata(draft:PreferenceDraft|undefined){
  if(!draft)return;
  pendingPreferenceOperations.current=mergePreferenceIntents(draft.pendingOperations,pendingPreferenceOperations.current);
  pendingPreferences.current={...pendingPreferences.current,...preferenceOperationPatch()};
  if(serverPreferenceRevision.current===undefined&&draft.serverRevision!==undefined){serverPreferenceRevision.current=draft.serverRevision;serverPreferences.current=settingsFields(draft.serverSettings);serverPreferenceFieldRevisions.current=preferenceFieldRevisions({fieldRevisions:draft.serverFieldRevisions});}
  preferenceBase.current={...settingsFields(draft.baseSettings),...preferenceBase.current};
  preferenceBaseRevisions.current={...Object.fromEntries(Object.keys(settingsFields(draft.baseSettings)).map(key=>[key,draft.serverRevision||0])),...preferenceFieldRevisions({fieldRevisions:draft.baseFieldRevisions}),...preferenceBaseRevisions.current};
  for(const [field,intent]of Object.entries(pendingPreferenceOperations.current)){if(intent.baseValue!==undefined)preferenceBase.current={...preferenceBase.current,[field]:intent.baseValue};if(intent.baseRevision!==undefined)preferenceBaseRevisions.current[field]=intent.baseRevision;}
 }
 async function persistPreferences(accountId:string){await writePreferenceDraft(accountId,runtime.current.settings,Object.keys(pendingPreferences.current).length>0,pendingPreferences.current,preferenceSyncMetadata());}
 function unconfirmedPreferences(){return new UserFacingError({kind:"connection",title:"Your account preferences are unavailable.",message:"Sakura has not confirmed these preferences. Try again to load your account choices.",action:"Try again"});}
 async function refreshPreferenceBase(response:Record<string,unknown>,accountId:string){
  if(preferenceRevision(response)===undefined||!Object.keys(settingsFields(response.settings||response)).length)throw unconfirmedPreferences();
  const remote={...DEFAULT_SETTINGS,...fullSettings(response.settings||response)},fieldRevisions=preferenceFieldRevisions(response),rebased=rebasePreferences(pendingPreferences.current,preferenceBase.current,remote,{base:preferenceBaseRevisions.current,remote:fieldRevisions});
  const discarded=Object.fromEntries(Object.entries(pendingPreferenceOperations.current).filter(([field])=>!(field in rebased.pending)));
  await acknowledgePreferenceIntents(accountId,discarded);
  if(activeAccountId.current!==accountId)return;
  pendingPreferenceOperations.current=Object.fromEntries(Object.entries(pendingPreferenceOperations.current).filter(([field,intent])=>discarded[field]?.operationId!==intent.operationId));
  pendingPreferences.current={...rebased.pending,...preferenceOperationPatch()};
  preferenceBase.current=Object.fromEntries(Object.keys(pendingPreferences.current).map(key=>[key,remote[key as keyof UserSettings]])) as Partial<UserSettings>;
  preferenceBaseRevisions.current=Object.fromEntries(Object.keys(pendingPreferences.current).map(key=>[key,fieldRevisions[key]||0]));
  serverPreferenceFieldRevisions.current=fieldRevisions;serverPreferences.current=remote;serverPreferenceRevision.current=preferenceRevision(response);
  applySettings({...remote,...pendingPreferences.current});
  if(rebased.conflicts.length)notify("Your newer choices from another device are now in use.");
 }
 async function sendPreferenceChanges(accountId:string,initial?:Record<string,unknown>,signal?:AbortSignal){
  const epoch=accountGeneration.current,current=()=>epoch===accountGeneration.current&&activeAccountId.current===accountId&&!signal?.aborted;
  if(initial){await refreshPreferenceBase(initial,accountId);if(!current())return;await persistPreferences(accountId);}
  else if(serverPreferenceRevision.current===undefined){const remote=await accountJson<Record<string,unknown>>("/api/v2/settings",{signal},"save",accountId);if(!current())return;await refreshPreferenceBase(remote,accountId);if(!current())return;await persistPreferences(accountId);}
  for(let attempt=0;attempt<3&&current();attempt++){
   const dirty={...pendingPreferences.current};if(!Object.keys(dirty).length)return;
   const sentOperations=Object.fromEntries(Object.entries(pendingPreferenceOperations.current).filter(([field,intent])=>JSON.stringify(dirty[field as keyof UserSettings])===JSON.stringify(intent.value)));
   const expectedRevision=serverPreferenceRevision.current;
   try{
    const response=await accountJson<Record<string,unknown>>("/api/v2/settings",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({...dirty,...(expectedRevision!==undefined?{expectedRevision}:{})}),signal},"save",accountId);
    if(!current())return;
    if(!validPreferenceReceipt(response,dirty,expectedRevision))throw unconfirmedPreferences();
    const remote={...DEFAULT_SETTINGS,...fullSettings(response.settings||response)};
    await acknowledgePreferenceIntents(accountId,sentOperations);if(!current())return;
    pendingPreferenceOperations.current=Object.fromEntries(Object.entries(pendingPreferenceOperations.current).filter(([field,intent])=>sentOperations[field]?.operationId!==intent.operationId));
    pendingPreferences.current={...unacknowledgedPreferences(pendingPreferences.current,dirty),...preferenceOperationPatch()};
    preferenceBase.current=Object.fromEntries(Object.keys(pendingPreferences.current).map(key=>[key,remote[key as keyof UserSettings]])) as Partial<UserSettings>;
    const fieldRevisions=preferenceFieldRevisions(response);preferenceBaseRevisions.current=Object.fromEntries(Object.keys(pendingPreferences.current).map(key=>[key,fieldRevisions[key]||0]));
    pendingPreferenceOperations.current=Object.fromEntries(Object.entries(pendingPreferenceOperations.current).map(([field,intent])=>[field,{...intent,baseValue:remote[field as keyof UserSettings],baseRevision:fieldRevisions[field]||0}]));
    serverPreferenceFieldRevisions.current=fieldRevisions;serverPreferences.current=remote;serverPreferenceRevision.current=preferenceRevision(response);
    applySettings({...remote,...pendingPreferences.current});await persistPreferences(accountId);
    if(current()){setNotice(null);if(["seedArtists","seedGenres","seedArtistSelections","discovery","artistVariety","repeatTolerance","newReleaseBias","deepCutBias","timeAware","learnFromListening","explicitContent","onboarded","timeZone"].some(key=>key in dirty))invalidateResources(accountId);}
    return;
   }catch(error){
    if(!current())return;
    if(!(error instanceof UserFacingError)||error.status!==409)throw error;
    const remote=await accountJson<Record<string,unknown>>("/api/v2/settings",{signal},"save",accountId);if(!current())return;await refreshPreferenceBase(remote,accountId);if(!current())return;await persistPreferences(accountId);
    if(attempt===2&&Object.keys(pendingPreferences.current).length)throw new UserFacingError({kind:"busy",title:"Settings are changing on another device.",message:"Your latest account choices are shown here. Try saving your remaining changes again.",action:"Save again"},409);
   }
  }
 }
 async function syncSettings(accountId:string,signal?:AbortSignal){
  const epoch=accountGeneration.current;const operation=settingsQueue.current.catch(()=>{}).then(async()=>{
   if(epoch!==accountGeneration.current||activeAccountId.current!==accountId)return;
   const response=await accountJson<Record<string,unknown>>("/api/v2/settings",{signal},"save",accountId),draft=await readPreferenceDraft(accountId);
   if(signal?.aborted||epoch!==accountGeneration.current||activeAccountId.current!==accountId)return;
   restorePreferenceMetadata(draft);
   pendingPreferences.current={...(draft?.pending?settingsFields(draft.pendingPatch||draft.settings):{}),...pendingPreferences.current,...preferenceOperationPatch()};
   await sendPreferenceChanges(accountId,response,signal);
  });settingsQueue.current=operation.catch(()=>{});
  try{await operation;}catch(error){
   if(epoch!==accountGeneration.current||activeAccountId.current!==accountId)return;
   if(["connection","offline","storage"].includes(userIssue(error).kind)){
    const saved=await readPreferenceDraft(accountId).catch(()=>undefined);
    if(epoch!==accountGeneration.current||activeAccountId.current!==accountId||saved)return;
   }
   throw error;
  }
 }
 function applySettings(value:UserSettings){
  value={...DEFAULT_SETTINGS,...fullSettings(value)};setArtistChoiceVersion(artistChoiceKey(value));
  const previous=runtime.current.settings;
  if(JSON.stringify(previous)===JSON.stringify(value))return;
  settingsVersion.current++;smartController.current?.abort();if(runtime.current.volume!==(value.volume??.8))collectAudible();
  if(previous.privateSession!==value.privateSession||previous.learnFromListening!==value.learnFromListening){flushListen(false,true);audible.current={eventId:cryptoId(),sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:audio.current?.currentTime||0,context:audible.current.context,contextId:audible.current.contextId};}
  runtime.current.settings=value;setSettings(value);
  const level=value.volume??.8;runtime.current.volume=level;setVolumeState(level);if(audioEngine.current)audioEngine.current.setVolume(level);else if(audio.current)audio.current.volume=level;
  runtime.current.shuffle=value.shuffle??false;setShuffleState(value.shuffle??false);const repeat=value.repeat??"off";if(repeat!==runtime.current.repeat)repeatAnchorEntry.current=repeat==="all"?runtime.current.currentEntryId:null;runtime.current.repeat=repeat;setRepeatState(repeat);
  const owner=activeAccountId.current;
  if(owner&&previous.timeZone!==value.timeZone){
   // New calendar windows/charts follow the current zone. Persisted stories
   // remain anchored to their own saved timezone on the server.
   for(const prefix of ["/api/v2/bloom","/api/v2/profile","/api/v2/history"])invalidateResources(owner,prefix);
   invalidateRecommendationResources(owner);
  }
 }
 function playbackPosition(){const a=audio.current,pending=pendingMediaRestore.current;if(a?.src&&pending?.token===generation.current&&pending.address===a.src)return pending.positionMs;return a?.src&&activeSource.current&&Number.isFinite(a.currentTime)&&(a.currentTime>0||Number.isFinite(a.duration))?Math.max(0,a.currentTime*1000):restoredPosition.current;}
 function attachPlaybackSource(a:HTMLAudioElement,address:string,token:number){a.src=address;pendingMediaRestore.current={token,address:a.src,positionMs:restoredPosition.current};a.load();}
 function restorePlaybackPosition(a:HTMLAudioElement){
  const pending=pendingMediaRestore.current;
  if(!pending||pending.token!==generation.current||pending.address!==a.src)return;
  // A stream can start before a finite duration is known. Starting at zero
  // needs no seek: once it advances, later metadata must retain that progress.
  if(pending.positionMs===0){if(!Number.isFinite(a.duration)&&!(a.currentTime>0))return;}
  else{
   if(!Number.isFinite(a.duration)&&a.duration!==Infinity)return;
   const target=Number.isFinite(a.duration)?Math.min(pending.positionMs/1000,Math.max(0,a.duration-.1)):pending.positionMs/1000;
   try{if(Math.abs(a.currentTime-target)>.025)a.currentTime=target;}catch{return;}
  }
  pendingMediaRestore.current=null;restoredPosition.current=a.currentTime*1000;setPosition(restoredPosition.current);audible.current.media=a.currentTime;audible.current.last=performance.now();
 }
 function saveListening(explicit=true){const r=runtime.current;if(!r.account)return;lastSnapshot.current=Date.now();listeningSync.current?.change(sessionState(r.queue,r.currentEntryId,playbackPosition(),sleepUntil.current),explicit);}
 function restoreListening(state:ListeningSession){playbackChoiceVersion.current++;cancelPlaybackRecovery();if(runtime.current.track)prepareAutomatic(effectiveId(runtime.current.track));revokePartialPlayback();flushListen(false,true);generation.current++;resolveController.current?.abort();clearPreparedQueueAudio();activeSource.current?.release?.();activeSource.current=null;playbackWatchdog.current.clear();audio.current?.pause();if(audio.current){audio.current.removeAttribute("src");audio.current.load();}const entry=state.queue.find(item=>item.entryId===state.currentEntryId);
  // A restored queue carries a position, but the next playback needs its own history identity.
  audible.current={eventId:entry?cryptoId():"",sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:0,context:entry?.context||"direct",contextId:entry?.contextId||null};
  runtime.current.queue=state.queue;runtime.current.currentEntryId=entry?.entryId||null;runtime.current.track=entry?.track||null;runtime.current.status=entry?"paused":"idle";repeatAnchorEntry.current=runtime.current.repeat==="all"?entry?.entryId||null:null;setQueue(state.queue);setCurrentEntryId(entry?.entryId||null);setTrack(entry?.track||null);restoredPosition.current=state.positionMs;setPosition(state.positionMs);setDuration(entry?.track.durationMs||0);setStatus(entry?"paused":"idle");setError(null);armSleep(state.sleepUntil);}
 async function syncFavorites(accountId:string,signal?:AbortSignal){
  const epoch=accountGeneration.current;
  const operation=favoritesQueue.current.catch(()=>{}).then(async()=>{
   if(epoch!==accountGeneration.current||likeJobs.current.size||signal?.aborted)return;
   for(const [id,intent]of Object.entries(favoriteDeliveries.current)){if(epoch!==accountGeneration.current||signal?.aborted)return;await sendFavoriteIntent(accountId,id,intent);}
   const version=favoriteVersion.current,draft=await readFavoriteDraft(accountId);
   if(epoch!==accountGeneration.current||version!==favoriteVersion.current||signal?.aborted)return;
   pendingFavorites.current=mergeFavoriteIntents(draft?.pending,pendingFavorites.current);favoriteRevisions.current=mergeFavoriteRevisions(draft?.revisions,favoriteRevisions.current);
   const page=await accountJson<FavoriteStateSnapshot>("/api/v2/library/state",{signal},"page",accountId);
   if(!page.favoriteStates||typeof page.favoriteStates!=="object"||Array.isArray(page.favoriteStates))throw new UserFacingError(responseIssue(502,null,"page"));
   const favorites=new Set<string>(),snapshotStates:FavoriteStateSnapshot["favoriteStates"]={};
   for(const [id,state]of Object.entries(page.favoriteStates)){
    if(!isUuid(id)||!state||typeof state.liked!=="boolean"||!Number.isSafeInteger(state.revision)||state.revision<0)throw new UserFacingError(responseIssue(502,null,"page"));
    snapshotStates[id]={liked:state.liked,revision:state.revision};
   }
   if(epoch!==accountGeneration.current||version!==favoriteVersion.current||likeJobs.current.size||signal?.aborted)return;
   for(const [id,state]of Object.entries(snapshotStates)){if(state.liked)favorites.add(id);else favorites.delete(id);}
   favoriteRevisions.current=mergeFavoriteRevisions(favoriteRevisions.current,Object.fromEntries(Object.entries(snapshotStates).map(([id,state])=>[id,state.revision])));
   likedRef.current=favoriteOverlay(favorites,pendingFavorites.current,effectiveId);setLiked(likedRef.current);
   await writeFavoriteDraft(accountId,likedRef.current,pendingFavorites.current,favoriteRevisions.current,{states:snapshotStates});
   for(const [key,intent] of Object.entries(pendingFavorites.current)){if(epoch!==accountGeneration.current||signal?.aborted)return;await sendFavoriteIntent(accountId,key,intent);}
  });favoritesQueue.current=operation.catch(()=>{});return operation;
 }
 const effectiveId=useCallback((t:MusicTrack)=>aliases.current[aliasKey(t)]||t.id,[]);
 function collectAudible(boundary?:{paused?:boolean;muted?:boolean}){const a=audio.current,state=audible.current,now=performance.now();if(a){const increment=audibleIncrement({mediaDeltaMs:(a.currentTime-state.media)*1000,wallDeltaMs:Math.max(0,now-state.last),playing:runtime.current.status==="playing"&&!state.terminal,paused:boundary?.paused??a.paused,seeking:a.seeking,privateSession:runtime.current.settings.privateSession,learnFromListening:runtime.current.settings.learnFromListening,muted:boundary?.muted??(a.muted||a.volume===0),volume:runtime.current.volume});
  if(increment>0){
   if(unflushedAudio.current.eventId!==state.eventId)unflushedAudio.current={eventId:state.eventId,slices:[]};
   const end=Date.now(),span=Math.max(1,Math.min(increment,now-state.last));
   unflushedAudio.current.slices.push({start:end-span,end,ms:increment});
  }
  state.ms+=increment;state.totalMs+=increment;state.media=a.currentTime;}state.last=now;}
 function restartListeningAfterClear(cutoff:number){
  collectAudible();
  const state=audible.current,eventId=cryptoId();
  const slices=unflushedAudio.current.eventId!==state.eventId||!Number.isFinite(cutoff)?[]:unflushedAudio.current.slices.flatMap(slice=>{
   if(slice.end<=cutoff)return [];
   const start=Math.max(cutoff,slice.start);
   return [{start,end:slice.end,ms:slice.ms*(slice.end-start)/(slice.end-slice.start)}];
  });
  const ms=slices.reduce((sum,slice)=>sum+slice.ms,0);
  unflushedAudio.current={eventId,slices};
  audible.current={...state,eventId,sequence:0,ms,totalMs:ms,terminal:false};
 }
 function invalidateRecommendationResources(owner:string){for(const prefix of ["/api/v2/taste","/api/v2/feed","/api/v2/home","/api/v2/mixes","/api/v2/smart-queue","/api/v2/search/suggestions"])invalidateResources(owner,prefix);}
 function feedbackKey(items:readonly TasteFeedback[]){const stamp=(value:string|number|null|undefined)=>value==null?null:typeof value==="number"?value:Date.parse(value);return JSON.stringify(items.map(item=>[item.target,item.targetId,item.kind,stamp(item.expiresAt),tasteStamp(item.updatedAt)]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));}
 function listeningKey(items:readonly ListeningEvidence[]){return JSON.stringify(items.map(item=>[item.recordingId,Number(item.audibleMs),Number(item.playCount),Number(item.completedCount),Number(item.skippedCount),item.lastPlayedAt==null?null:typeof item.lastPlayedAt==="number"?item.lastPlayedAt:Date.parse(item.lastPlayedAt),[...(item.hours||[])].sort((a,b)=>a-b),[...(item.hourWeights||[])].map(weight=>[weight.hour,Number(weight.audibleMs)]).sort((a,b)=>a[0]-b[0])]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));}
 function saveTasteEvidence(accountId:string){const snapshot={history:[...tasteEvidence.current.history],feedback:[...tasteEvidence.current.feedback]};tasteWrite.current=tasteWrite.current.catch(()=>{}).then(()=>localWrite(accountId,"personalization-evidence",snapshot));void tasteWrite.current.catch(()=>{});}
 async function syncTasteEvidence(owner:string){if(tasteSync.current)return tasteSync.current;const operation=refreshTasteEvidence(owner);tasteSync.current=operation;try{await operation;}finally{if(tasteSync.current===operation)tasteSync.current=null;}}
 async function refreshTasteEvidence(owner:string){
  const epoch=accountGeneration.current,before=tasteVersion.current;
  const data=await accountJson<{feedback:TasteFeedback[];tasteEvidence:ListeningEvidence[];historyClearedAt?:string|null;historyDeletion?:{periodStart:string|null;clearedAt:string}|null;historyDeletions?:Array<{periodStart:string|null;clearedAt:string}>}>("/api/v2/taste",{},"page",owner);
  if(epoch!==accountGeneration.current||activeAccountId.current!==owner||!Array.isArray(data.feedback)||!Array.isArray(data.tasteEvidence))return;
  let feedbackChangedWhileLoading=before!==tasteVersion.current;
  let reconciledHistory:ListeningEvidence[]|null=null;
  const clearStamp=tasteStamp(data.historyClearedAt),knownClearStamp=tasteStamp(lastTasteClearAt.current),advanced=!!clearStamp&&(!knownClearStamp||clearStamp>knownClearStamp);
  if(advanced){
   const after=knownClearStamp||"";
   const deletions=(Array.isArray(data.historyDeletions)?data.historyDeletions:[data.historyDeletion||{periodStart:null,clearedAt:data.historyClearedAt!}]).filter(deletion=>(tasteStamp(deletion.clearedAt)||"")>after).sort((a,b)=>(tasteStamp(a.clearedAt)||"").localeCompare(tasteStamp(b.clearedAt)||""));
   restartListeningAfterClear(Date.parse(data.historyClearedAt!));
   // Start from the server's retained history before asynchronous local erasure.
   // Listening recorded during that work then adds to this trusted snapshot.
   tasteEvidence.current.history=data.tasteEvidence.slice(0,500);reconciledHistory=tasteEvidence.current.history;saveTasteEvidence(owner);
   for(const deletion of deletions){const cutoff=Date.parse(deletion.clearedAt),start=deletion.periodStart?Date.parse(deletion.periodStart):NaN,days=(cutoff-start)/86400000,period=Math.abs(days-7)<.001?"week":Math.abs(days-30)<.001?"month":"all";await clearListeningOutbox(owner,period,cutoff);if(epoch!==accountGeneration.current||activeAccountId.current!==owner||(tasteStamp(lastTasteClearAt.current)||"")>=(clearStamp||""))return;if((tasteStamp(deletion.clearedAt)||"")>(tasteStamp(lastTasteClearAt.current)||""))lastTasteClearAt.current=deletion.clearedAt;await localWrite(owner,"personalization-clear-marker",lastTasteClearAt.current).catch(()=>{});}
   feedbackChangedWhileLoading ||= before!==tasteVersion.current;
   if((tasteStamp(lastTasteClearAt.current)||"")>(clearStamp||""))return;
   tasteVersion.current++;window.dispatchEvent(new CustomEvent("sakura-listening-erased",{detail:{accountId:owner}}));
  }else if(before!==tasteVersion.current)return;
  const feedback=feedbackChangedWhileLoading? tasteEvidence.current.feedback:data.feedback.map(item=>({target:item.target,targetId:item.targetId,kind:item.kind,expiresAt:item.expiresAt??null,updatedAt:item.updatedAt})),history=reconciledHistory&&tasteEvidence.current.history!==reconciledHistory?tasteEvidence.current.history:data.tasteEvidence.slice(0,500);
  const feedbackChanged=feedbackKey(tasteEvidence.current.feedback)!==feedbackKey(feedback),historyChanged=listeningKey(tasteEvidence.current.history)!==listeningKey(history);
  if(!advanced&&!feedbackChanged&&!historyChanged)return;
  tasteVersion.current++;tasteEvidence.current={history,feedback};saveTasteEvidence(owner);
  if(advanced)invalidateResources(owner,"/api/v2/",true);
  else{invalidateRecommendationResources(owner);if(historyChanged){invalidateResources(owner,"/api/v2/profile");invalidateResources(owner,"/api/v2/history");invalidateResources(owner,"/api/v2/bloom/shelf");}}
  // New measurements update the journal without rearranging a feed or cancelling
  // a queue the listener has already requested. Changed choices and erasure do.
  if(advanced||feedbackChanged)window.dispatchEvent(new CustomEvent("sakura-taste-updated",{detail:{accountId:owner,authoritative:true}}));
 }
 function flushListen(completed=false,finished=false,skipped=false,checkpoint=false){collectAudible();const r=runtime.current,state=audible.current;let remaining=Math.floor(state.ms);if(!r.account||!r.track||!isUuid(r.track.id)||r.settings.privateSession||r.settings.learnFromListening===false||state.terminal||(!remaining&&!completed&&!finished)||(!remaining&&state.sequence===0&&!completed))return;
  const owner=r.account.id,recordingId=r.track.id,first=state.sequence===0,total=remaining,stamp=new Date().toISOString();
  const existing=tasteEvidence.current.history.find(item=>item.recordingId===recordingId),evidence:ListeningEvidence={recordingId,audibleMs:Number(existing?.audibleMs||0)+total,playCount:Number(existing?.playCount||0)+(first?1:0),completedCount:Number(existing?.completedCount||0)+(completed?1:0),skippedCount:Number(existing?.skippedCount||0)+(skipped?1:0),lastPlayedAt:stamp};
  tasteVersion.current++;tasteEvidence.current.history=[evidence,...tasteEvidence.current.history.filter(item=>item.recordingId!==recordingId)].slice(0,500);saveTasteEvidence(owner);
  const save=checkpoint?queueListen:deliverListen;
  unflushedAudio.current={eventId:state.eventId,slices:[]};
  do{const msPlayed=Math.min(120000,remaining);remaining-=msPlayed;const chunk:ListenChunk={eventId:state.eventId,recordingId,sequence:state.sequence++,msPlayed,positionMs:Math.max(0,Math.floor(playbackPosition())),completed:completed&&remaining===0,skipped:skipped&&remaining===0,context:state.context,...(state.contextId?{contextId:state.contextId}:{}),finished:finished&&remaining===0,occurredAt:new Date(Date.now()-remaining).toISOString()};state.ms-=msPlayed;void save(owner,chunk).catch(()=>reportError(new UserFacingError({kind:"storage",title:"This listening activity is waiting for storage.",message:"Keep Sakura open and allow browser storage so it can retry saving your listening.",action:"Check again"})));}while(remaining>0);
  if(finished)state.terminal=true;
 }
 useEffect(()=>{let live=true;const controller=new AbortController();if(!activeAccountId.current)applySettings({...DEFAULT_SETTINGS,...cachedPreferences()});
  const deviceReads=new Map<string,ReturnType<typeof startDeviceReads>>();
  function startDeviceReads(id:string){
   const essential=Promise.all([
    localRead<Record<string,string>>(id,"aliases").catch(()=>undefined),localRead<string>(id,"personalization-clear-marker").catch(()=>undefined),
    readFavoriteDraft(id).catch(()=>undefined),localRead<string[]>(id,"liked").catch(()=>undefined),
    readPreferenceDraft(id).catch(()=>undefined),localRead<UserSettings>(id,"settings").catch(()=>undefined),
   ]);
   const optional=Promise.all([localRead<LocalTasteEvidence>(id,"personalization-evidence").catch(()=>undefined),localRead<QueueEntry[]>(id,"smart-parked-picks").catch(()=>undefined)]);
   return {essential,optional};
  }
  function readDevice(id:string){const present=deviceReads.get(id);if(present)return present;const result=startDeviceReads(id);deviceReads.set(id,result);return result;}
  // Read remembered-device data while the authoritative identity is verified.
  // These reads publish nothing until restoreDevice confirms the same account.
  const remembered=lastAccount().catch(()=>undefined);
  void remembered.then(user=>{if(live&&user?.id)readDevice(user.id);});
  async function restoreDevice(user:Account){
   beginClientJourney("device_restore");
   const epoch=accountGeneration.current,current=()=>live&&!controller.signal.aborted&&epoch===accountGeneration.current&&activeAccountId.current===user.id;
   const version=favoriteVersion.current,tasteBefore=tasteVersion.current,preferencesBefore=settingsVersion.current;
   // Download validation may scan many files. It must not hold the first screen.
   void managerFor(user.id).hydrated.catch(error=>{if(current())reportError(error,"download");});
   const reads=readDevice(user.id),picksBefore=parked.current;
   const [savedAliases,clearMarker,favoriteDraft,favorites,draft,cached]=await reads.essential;if(!current())return;
   const deliveries=await readFavoriteDeliveries(user.id);if(!current())return;favoriteDeliveries.current={...deliveries,...favoriteDeliveries.current};
   const mergedAliases={...savedAliases,...aliases.current};if(Object.keys(mergedAliases).some(key=>mergedAliases[key]!==aliases.current[key])){aliases.current=mergedAliases;setAliasesRevision(version=>version+1);}
   if(typeof clearMarker==="string"&&Number.isFinite(Date.parse(clearMarker))&&(!lastTasteClearAt.current||Date.parse(clearMarker)>Date.parse(lastTasteClearAt.current)))lastTasteClearAt.current=clearMarker;
   if(preferencesBefore===settingsVersion.current&&(draft||cached)){restorePreferenceMetadata(draft);if(draft?.pending)pendingPreferences.current={...settingsFields(draft.pendingPatch||draft.settings),...pendingPreferences.current};applySettings({...DEFAULT_SETTINGS,...fullSettings(draft?.settings||cached),...pendingPreferences.current});}
   if(current()&&version===favoriteVersion.current&&!likeJobs.current.size){pendingFavorites.current=mergeFavoriteIntents(favoriteDraft?.pending,pendingFavorites.current);favoriteRevisions.current=mergeFavoriteRevisions(favoriteDraft?.revisions,favoriteRevisions.current);likedRef.current=favoriteOverlay(favoriteDraft?.likedIds||favorites||[],pendingFavorites.current,effectiveId);setLiked(likedRef.current);}
   finishClientJourney("device_restore");
   void reads.optional.then(([savedTaste,savedPicks])=>{
    if(!current())return;
    if(tasteBefore===tasteVersion.current&&savedTaste&&Array.isArray(savedTaste.history)&&Array.isArray(savedTaste.feedback))tasteEvidence.current={history:savedTaste.history.slice(0,500),feedback:savedTaste.feedback};
    if(parked.current===picksBefore&&Array.isArray(savedPicks)){parked.current=savedPicks.filter(entry=>typeof entry?.entryId==="string"&&typeof entry.track?.id==="string"&&typeof entry.track?.title==="string"&&Array.isArray(entry.track?.artists)&&typeof entry.track?.reference?.id==="string").slice(0,2000);setParkedPicks(parked.current);}
   }).catch(()=>{});
  }
  void(async()=>{try{
   if(navigator.onLine===false)throw new UserFacingError({kind:"offline",title:"You're offline.",message:"Your saved music is ready on this device.",action:"Check connection"});
   beginClientJourney("bootstrap");const data=await requestJson<{profile:Account}>("/api/v2/bootstrap",{signal:controller.signal},{context:"account"});finishClientJourney("bootstrap");const user=data.profile;if(!user?.id)throw new UserFacingError(responseIssue(502,null,"account"));if(!live)return;switchAccount(user);setAccount(user);setOffline(false);setError(null);void rememberAccount(user).catch(()=>{});await restoreDevice(user);
   if(live&&!controller.signal.aborted)setBooting(false);
   // Each reconciler retains its account/revision guards; none gates page use.
   void syncSettings(user.id,controller.signal).catch(e=>{if(!controller.signal.aborted&&live)reportSyncError(e,()=>setConnectionVersion(v=>v+1));});
   void syncFavorites(user.id,controller.signal).catch(e=>{if(live&&!controller.signal.aborted)reportSyncError(e,()=>setConnectionVersion(v=>v+1));});
   void syncTasteEvidence(user.id).catch(()=>{});
  }catch(e){if(controller.signal.aborted)return;if(userIssue(e).kind==="session"){if(live){await forgetActiveAccount().catch(()=>{});switchAccount(null);setAccount(null);setError(null);}return;}const saved=await remembered;if(saved&&live){switchAccount(saved);setAccount(saved);setOffline(true);await restoreDevice(saved);}else if(live)setError(userMessage(e,"account"));}finally{if(live)setBooting(false);}})();
  const online=()=>{passiveReads.current?.coordinator.invalidate();autoplayRetry.current.clear();setConnectionVersion(v=>v+1);drainOfflineCompanions();};const offlineEvent=()=>setOffline(true);window.addEventListener("online",online);window.addEventListener("offline",offlineEvent);
  return()=>{live=false;controller.abort();window.removeEventListener("online",online);window.removeEventListener("offline",offlineEvent);};
 },[connectionVersion]);
 useEffect(()=>{const engineFor=(element:HTMLAudioElement)=>new MediaAudioEngine(element,{onBackgroundInterruption:()=>{if(audio.current===element)resetNativeMedia.current();}});let a=new Audio();a.preload="metadata";a.defaultPlaybackRate=1;a.playbackRate=1;a.preservesPitch=true;a.volume=.8;audio.current=a;audioEngine.current=engineFor(a);audioEngine.current.setVolume(runtime.current.volume);let watchdog:ReturnType<typeof setTimeout>|null=null;let watchdogAnchor:{source:unknown;token:number;url:string;position:number}|null=null;
  const clearWatchdog=()=>{if(watchdog)clearTimeout(watchdog);watchdog=null;watchdogAnchor=null;};
  const failPlayback=(error?:unknown,stalled=false)=>{
   if(expireSleep())return;
   const source=activeSource.current,code=a.error?.code,failure=error||new Error("The audio source failed");
   const deviceAudio=a.src.startsWith("blob:"),offline=navigator.onLine===false;
   const transient=stalled||code===2||(error instanceof Error||error instanceof DOMException)&&["NetworkError","TimeoutError"].includes(error.name);
   if(deviceAudio&&retryDeviceAudio())return;
   const failedDeviceAudio=deviceAudio||source?.skipDeviceAudio===true;
   if((failedDeviceAudio||offline||transient&&document.visibilityState==="hidden")&&continueWithCachedAudio(failedDeviceAudio))return;
   if(offline&&skipFailedAutomatic(failure))return;
   if(!deviceAudio&&source&&(transient||code===4&&source.progressive)&&recoverPlayback(source.recoveryAttempt,source.skipDeviceAudio))return;
   if(skipFailedAutomatic(failure))return;
   if(runtime.current.track)readySources.current.delete(runtime.current.track.id);
   stopPlaybackTransport();runtime.current.status="error";setStatus("error");setError("This audio source stopped responding. Try the song again.");
  };
  const switchToFallback=()=>{const source=activeSource.current;if(navigator.onLine===false||!a.src||!source?.fallbackUrl||source.used||source.token!==generation.current||!["resolving","buffering","playing"].includes(runtime.current.status))return false;clearWatchdog();source.used=true;collectAudible();restoredPosition.current=playbackPosition();runtime.current.status="buffering";setStatus("buffering");setError(null);attachPlaybackSource(a,source.fallbackUrl,source.token);if(runtime.current.track){runtime.current.track={...runtime.current.track,audioUrl:source.fallbackUrl};setTrack(runtime.current.track);}void playAttachedAudio(source).catch(error=>{if(activeSource.current===source&&source.token===generation.current&&!holdBlockedPlayback(error))failPlayback(error);});return true;};
  const armWatchdog=()=>{
   const source=activeSource.current;if(!source||!a.src||source.token!==generation.current||a.ended||["paused","idle","error"].includes(runtime.current.status)){clearWatchdog();return;}
   const position=a.currentTime,token=source.token,url=a.src;
   // Repeated waiting/stalled/timeupdate events are not progress and must not postpone recovery.
   if(watchdog&&watchdogAnchor?.source===source&&watchdogAnchor.token===token&&watchdogAnchor.url===url&&Math.abs(position-watchdogAnchor.position)<.05)return;
   clearWatchdog();watchdogAnchor={source,token,url,position};watchdog=setTimeout(()=>{
    watchdog=null;watchdogAnchor=null;const current=activeSource.current;
    if(current===source&&current.token===token&&token===generation.current&&a.src===url&&!a.ended&&!["paused","idle","error"].includes(runtime.current.status)){
     if(Math.abs(a.currentTime-position)>=.05){armWatchdog();return;}
     if(!switchToFallback())failPlayback(undefined,true);
    }
   },12000);
  };
  playbackWatchdog.current={arm:armWatchdog,clear:clearWatchdog};playbackFallback.current=switchToFallback;
  const time=()=>{if(!a.src||!activeSource.current||expireSleep())return;restorePlaybackPosition(a);collectAudible();const source=activeSource.current;if(source&&!a.seeking&&runtime.current.status==="playing"&&a.currentTime*1000-source.recoveryPositionMs>=5000){source.recoveryAttempt=0;automaticFailures.current=0;}if(runtime.current.status==="playing"&&Date.now()-lastSnapshot.current>5000)saveListening(false);progressStore.update({positionMs:playbackPosition(),...(Number.isFinite(a.duration)?{durationMs:a.duration*1000}:{})});armWatchdog();};
  const playing=()=>{if(!a.src||!activeSource.current||a.paused||expireSleep())return;finishClientJourney("playback");restorePlaybackPosition(a);void audioEngine.current?.resume().catch(()=>{});runtime.current.status="playing";setStatus("playing");setSystemPlaybackState("playing");
   // WebKit may have had no native command listener at mount. Publish again
   // once this element owns playback, including after a source or element change.
   setSystemMediaActions(dispatchSystemMediaAction.current);
   audible.current.last=performance.now();audible.current.media=a.currentTime;armWatchdog();continuationRef.current();};
  const paused=()=>{if(!activeSource.current||!a.paused||a.ended||playbackRecovery.current)return;clearWatchdog();collectAudible({paused:false});flushListen();if(!["resolving","error","idle"].includes(runtime.current.status)){
   // Native controls and device interruptions can pause outside pause(). Their
   // choice must also win over an unfinished source or automatic queue lookup.
   if(runtime.current.status!=="paused")playbackChoiceVersion.current++;
   cancelPendingHandoff();
   runtime.current.status="paused";setStatus("paused");setSystemPlaybackState("paused");saveListening(false);
  }};
  const waiting=()=>{if(!a.src||!activeSource.current||a.paused||!["buffering","playing"].includes(runtime.current.status))return;collectAudible();runtime.current.status="buffering";setStatus("buffering");armWatchdog();};
  // A rejected Play promise can load the fallback before WebKit delivers the
  // original error event. load() clears MediaError; that queued event no longer
  // belongs to the attached source and must not stop its replacement.
  const failure=()=>{if(!a.src||!a.error||!["buffering","playing"].includes(runtime.current.status))return;clearWatchdog();if(navigator.onLine===false||!switchToFallback())failPlayback();};
  const ended=()=>{if(!a.src||!activeSource.current||!a.ended||runtime.current.status==="paused"||expireSleep())return;clearWatchdog();if(lyricTimingOwner.current&&runtime.current.track&&lyricTimingOwner.current.recordingId===effectiveId(runtime.current.track)&&lyricTimingOwner.current.entryId===runtime.current.currentEntryId){flushListen(true,true,false);runtime.current.status="paused";setStatus("paused");setSystemPlaybackState("paused");saveListening();window.dispatchEvent(new CustomEvent("sakura-lyric-timing-ended",{detail:lyricTimingOwner.current}));return;}collectAudible({paused:false});const outcome=listeningOutcome({naturalEnd:true,explicitSkip:false,audibleMs:audible.current.totalMs,durationMs:runtime.current.track?.durationMs||a.duration*1000});flushListen(outcome.completed,true,false);if(runtime.current.repeat==="one"){audible.current={eventId:cryptoId(),sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:0,context:audible.current.context,contextId:audible.current.contextId};a.currentTime=0;const token=generation.current;void a.play().catch(error=>{if(token===generation.current&&!holdBlockedPlayback(error))pause(false,true);});}else nextRef.current();};
  const metadata=()=>{if(!activeSource.current)return;restorePlaybackPosition(a);if(Number.isFinite(a.duration))setDuration(a.duration*1000);};
  const naturalSpeed=()=>{if(a.defaultPlaybackRate!==1)a.defaultPlaybackRate=1;if(a.playbackRate!==1)a.playbackRate=1;a.preservesPitch=true;};
  const volumeChanged=()=>{collectAudible({muted:nativeSound.current.muted||nativeSound.current.volume===0});nativeSound.current={muted:a.muted,volume:a.volume};};
  const mediaListeners:Array<[string,()=>void]>=[["loadedmetadata",metadata],["durationchange",metadata],["ratechange",naturalSpeed],["volumechange",volumeChanged],["loadstart",armWatchdog],["stalled",armWatchdog],["timeupdate",time],["playing",playing],["pause",paused],["waiting",waiting],["error",failure],["ended",ended]];
  const bindMedia=(element:HTMLAudioElement)=>{for(const [name,listener]of mediaListeners)element.addEventListener(name,listener);};
  const unbindMedia=(element:HTMLAudioElement)=>{for(const [name,listener]of mediaListeners)element.removeEventListener(name,listener);};
  bindMedia(a);
  resetNativeMedia.current=()=>{
   if(!audioEngine.current?.initialized)return;
   const old=a,address=old.src,source=activeSource.current,wasPlaying=!old.paused&&!old.ended;
   collectAudible();restoredPosition.current=playbackPosition();clearWatchdog();unbindMedia(old);
   // Retire promises and listeners owned by the captured element before it is
   // paused. Its queued events must not change the replacement's transport.
   if(source)source.transport++;
   old.pause();audioEngine.current.dispose();old.removeAttribute("src");old.load();
   a=new Audio();a.preload="metadata";a.defaultPlaybackRate=1;a.playbackRate=1;a.preservesPitch=true;a.muted=old.muted;
   audio.current=a;audioEngine.current=engineFor(a);audioEngine.current.setVolume(runtime.current.volume);bindMedia(a);
   if(address){attachPlaybackSource(a,address,generation.current);if(wasPlaying&&source){runtime.current.status="buffering";setStatus("buffering");void playAttachedAudio(source).catch(error=>{if(activeSource.current===source&&source.token===generation.current&&!holdBlockedPlayback(error))failPlayback(error);});}armWatchdog();}
  };
  const clock=setInterval(collectAudible,250),sync=setInterval(()=>flushListen(false,false,false,true),5000),hide=()=>flushListen(),online=()=>playbackRecovery.current?.resume();window.addEventListener("pagehide",hide);window.addEventListener("online",online);document.addEventListener("freeze",hide);
  return()=>{flushListen();clearPreparedQueueAudio();cancelPlaybackRecovery();clearWatchdog();playbackWatchdog.current={arm:()=>{},clear:()=>{}};playbackFallback.current=()=>false;generation.current++;resolveController.current?.abort();activeSource.current?.release?.();activeSource.current=null;downloadManager.current?.manager.dispose();downloadManager.current=null;downloadSnapshot.current={};downloadStore.clear();smartController.current?.abort();nextPlan.current.clear();autoplayRetry.current.clear();requestedDownloads.current.clear();sourceFlights.current.clear();indexFlights.current.clear();revokePartialPlayback();clearInterval(clock);clearInterval(sync);window.removeEventListener("pagehide",hide);window.removeEventListener("online",online);document.removeEventListener("freeze",hide);resetNativeMedia.current=()=>{};unbindMedia(a);a.pause();a.src="";audioEngine.current?.dispose();audioEngine.current=null;audio.current=null;if(toastTimer.current)clearTimeout(toastTimer.current);if(sleepTimer.current)clearTimeout(sleepTimer.current);};
 },[]);
 async function resolve(t:MusicTrack,signal:AbortSignal,options:{refresh?:boolean}={}):Promise<Resolved>{
  const key=JSON.stringify([activeAccountId.current,aliasKey(t),t.title,t.artists,t.artistsComplete,t.version,t.durationMs,!!options.refresh]);
  return sourceFlights.current.run(key,signal,sharedSignal=>resolveSource(t,sharedSignal,!!options.refresh));
 }
 async function resolveSource(t:MusicTrack,signal:AbortSignal,refresh=false):Promise<Resolved>{
  signal.throwIfAborted();const savedSource=!refresh&&downloadManager.current?.manager.playbackSourceFor(effectiveId(t));if(savedSource)return {...savedSource,resolvedAt:Date.now()};
  const epoch=accountGeneration.current;const owner=activeAccountId.current;if(!owner)throw new UserFacingError(responseIssue(401,null));const ready=!refresh&&readyPlaybackFor(t);if(ready){const value:Resolved={track:t,url:ready.url,assetId:ready.assetId,sizeBytes:ready.sizeBytes,resolvedAt:Date.now(),fallbackUrl:ready.fallbackUrl,sha256:ready.sha256,mimeType:ready.mimeType};readySources.current.set(t.id,value);return value;}const cached=!refresh&&readySources.current.get(effectiveId(t));if(cached&&Date.now()-cached.resolvedAt<4*60000)return cached;
 let result=await requestJson<ResolveRecordingResult>("/api/v2/recordings/resolve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reference:t.reference,expected:{title:t.title,artists:t.artists,artistsComplete:t.artistsComplete,version:t.version,durationMs:t.durationMs||undefined}}),signal},{context:"playback",accountId:owner});
 result=await waitForRecording(result,{signal,accountId:owner,origin:location.origin});
 if(signal.aborted||epoch!==accountGeneration.current||owner!==activeAccountId.current)throw new DOMException("Account changed","AbortError");if(result.status!=="resolved")throw new UserFacingError(responseIssue(result.status==="review"?409:503,result,"playback"));
 if(!result.playback?.url||!result.recording?.metadata)throw new UserFacingError(responseIssue(502,null,"playback"));
 const recording=result.recording;const resolved:MusicTrack={...t,...musicTrack(recording as unknown as Record<string,unknown>)};
  let aliasesChanged=false;const originalKey=aliasKey(t),identityChanged=effectiveId(t)!==resolved.id;
  for(const key of [originalKey,...resolved.references.map(ref=>ref.provider+":"+(ref.scope||"")+":"+ref.id)])if(aliases.current[key]!==resolved.id){aliases.current[key]=resolved.id;aliasesChanged=true;}
  if(identityChanged)setAliasesRevision(version=>version+1);
 if(aliasesChanged&&runtime.current.account)void localWrite(runtime.current.account.id,"aliases",{...aliases.current}).catch(()=>{});
  const value={track:resolved,url:result.playback.url,assetId:result.playback.assetId,sizeBytes:result.playback.sizeBytes,resolvedAt:Date.now(),fallbackUrl:result.playback.fallbackUrl,sha256:result.playback.sha256,mimeType:result.playback.mimeType};if(value.sha256)readySources.current.set(resolved.id,value);return value;
 }
 async function preparePlaybackAudio(t:MusicTrack,signal:AbortSignal,options:{complete?:boolean}={}):Promise<PreparedPlaybackAudio>{
  if(options.complete){
   signal.throwIfAborted();const owner=activeAccountId.current,epoch=accountGeneration.current;if(!owner)throw new UserFacingError(responseIssue(401,null));
   const managed=managerFor(owner);await managed.hydrated;signal.throwIfAborted();
   const lease=await managed.manager.prepareFull({...t,id:effectiveId(t)},signal);
   if(signal.aborted||owner!==activeAccountId.current||epoch!==accountGeneration.current){lease.release();signal.throwIfAborted();throw new DOMException("Account changed","AbortError");}
   const url=URL.createObjectURL(lease.audio.blob);let released=false;
   return {track:lease.audio.track,recordingId:lease.audio.track.id,url,progressive:false,sizeBytes:lease.audio.sizeBytes,release:()=>{if(released)return;released=true;URL.revokeObjectURL(url);lease.release();}};
  }
  signal.throwIfAborted();const owner=activeAccountId.current;if(!owner)throw new UserFacingError(responseIssue(401,null));const localId=effectiveId(t),local=await localRead<OfflineAudio>(owner,"audio:"+localId).catch(()=>undefined);signal.throwIfAborted();if(owner!==activeAccountId.current)throw new DOMException("Account changed","AbortError");
  if(validOfflineAudio(local)&&local.track.id===localId){const url=URL.createObjectURL(local.blob);let released=false;return {track:local.track,recordingId:local.track.id,url,progressive:false,release:()=>{if(released)return;released=true;URL.revokeObjectURL(url);}};}
  const managed=managerFor(owner);await managed.hydrated;signal.throwIfAborted();let result:Resolved;
  if(navigator.onLine===false){const partial=await managed.manager.getPartial(localId);if(!partial)throw new Error("This song is not saved on this device.");const fallback="/api/v2/recordings/"+localId+"/audio?assetId="+encodeURIComponent(partial.fingerprint.assetId);result={track:{...t,id:localId},url:fallback,fallbackUrl:fallback,assetId:partial.fingerprint.assetId,sizeBytes:partial.fingerprint.sizeBytes,sha256:partial.fingerprint.sha256,resolvedAt:Date.now()};}
  else result=await resolve(t,signal);
  signal.throwIfAborted();if(owner!==activeAccountId.current)throw new DOMException("Account changed","AbortError");const canonical=result.track,fallbackUrl=result.fallbackUrl;if(fallbackUrl&&new URL(fallbackUrl,location.origin).origin!==location.origin)throw new Error("The fallback audio address is invalid.");
  managed.manager.setPriorities(upcomingQueue(runtime.current.queue,runtime.current.currentEntryId).map(item=>effectiveId(item.track)),runtime.current.track?effectiveId(runtime.current.track):canonical.id);
  const playback=await partialPlaybackUrl(owner,result,(offset,chunkSignal,opening)=>{if(signal.aborted||owner!==activeAccountId.current)return Promise.reject(signal.reason??new DOMException("Playback stopped","AbortError"));return opening?managed.manager.ensureOpeningChunk(canonical.id,chunkSignal,offset):managed.manager.ensureChunk(canonical.id,offset,chunkSignal);});
  if(signal.aborted||owner!==activeAccountId.current){if(playback)revokePartialPlaybackUrl(playback);signal.throwIfAborted();throw new DOMException("Account changed","AbortError");}
  if(playback){void managed.manager.enqueue(canonical,{mode:"playback",requested:false}).catch(()=>{});try{await managed.manager.ensurePlaybackOpening(canonical.id,signal);signal.throwIfAborted();if(owner!==activeAccountId.current)throw new DOMException("Account changed","AbortError");}catch(error){revokePartialPlaybackUrl(playback);throw error;}let released=false;return {track:canonical,recordingId:canonical.id,url:playback,fallbackUrl,progressive:true,release:()=>{if(released)return;released=true;revokePartialPlaybackUrl(playback);}};}
  return {track:canonical,recordingId:canonical.id,url:result.url,fallbackUrl,progressive:false,release:()=>{}};
 }
 async function startEntry(entry:QueueEntry,resumeMs=0,recoveryAttempt=0,sourceContext?:{context:string;contextId?:string},automatic=false){
  if(recoveryAttempt===0)beginClientJourney("playback");
  if(audioTechnology(runtime.current.settings.audioTechnology)==="none"&&audioEngine.current?.initialized)resetNativeMedia.current();
  const previous=runtime.current,a=audio.current;
  if(recoveryAttempt===0&&document.visibilityState!=="hidden"&&!entry.localOnly&&previous.account&&previous.track&&previous.status==="playing"&&a?.src&&!a.paused&&effectiveId(previous.track)!==effectiveId(entry.track)&&!preparedQueueAudio.current.has(entry.entryId)){
   // Keep the audible source attached until the destination's opening bytes are ready.
   const owner=previous.account.id,epoch=accountGeneration.current,choice=playbackChoiceVersion.current,playback=generation.current;
   const controller=new AbortController();resolveController.current?.abort();resolveController.current=controller;pendingHandoff.current=controller;setPreparingTrack(entry.track);
   let prepared:PreparedPlaybackAudio|undefined;
   try{
    prepared=await preparePlaybackAudio(entry.track,controller.signal);
    if(controller.signal.aborted||epoch!==accountGeneration.current||choice!==playbackChoiceVersion.current||playback!==generation.current||owner!==activeAccountId.current||!runtime.current.queue.some(item=>item.entryId===entry.entryId)){prepared.release();return;}
    storePreparedQueueAudio(entry.entryId,{accountId:owner,track:prepared.track,url:prepared.url,fallbackUrl:prepared.fallbackUrl,release:prepared.release});
    if(resolveController.current===controller)resolveController.current=null;
    // The queue owns the prepared reader before playback startup can yield.
    if(pendingHandoff.current===controller){pendingHandoff.current=null;setPreparingTrack(null);}
    await startAttachedEntry(entry,resumeMs,recoveryAttempt,sourceContext,automatic);
   }catch(error){
    prepared?.release();
    if(!controller.signal.aborted&&epoch===accountGeneration.current&&choice===playbackChoiceVersion.current&&playback===generation.current)reportError(error,"playback",()=>void startEntry(entry,resumeMs,recoveryAttempt,sourceContext,automatic));
   }finally{if(resolveController.current===controller)resolveController.current=null;if(pendingHandoff.current===controller){pendingHandoff.current=null;setPreparingTrack(null);}}
   return;
  }
  return startAttachedEntry(entry,resumeMs,recoveryAttempt,sourceContext,automatic);
 }
 async function startAttachedEntry(entry:QueueEntry,resumeMs=0,recoveryAttempt=0,sourceContext?:{context:string;contextId?:string},automatic=false,skipDeviceAudio=false){
  if(expireSleep())return;
  if(recoveryAttempt===0)automaticPlaybackEntry.current=automatic?entry.entryId:null;
  const r=runtime.current,owner=r.account?.id;
  if(!owner){notify("Sign in to open your library.");return;}
  if(!audio.current)return;
  cancelPlaybackRecovery();
  const refreshSource=recoveryAttempt>0||r.status==="error"&&!!r.track&&effectiveId(r.track)===effectiveId(entry.track);
  if(r.track&&recoveryAttempt===0)prepareAutomatic(effectiveId(r.track));
  const resumeEvent=!!r.track&&effectiveId(r.track)===effectiveId(entry.track)&&!audible.current.terminal&&(resumeMs>0||recoveryAttempt>0||r.status==="paused"||r.status==="error");
  flushListen(false,!resumeEvent,!!r.track&&!resumeEvent&&r.status!=="error");
  if(resumeEvent){audible.current.last=performance.now();audible.current.media=0;}
  else audible.current={eventId:cryptoId(),sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:0,context:sourceContext?.context||entry.context||location.pathname.split("/")[1]||"direct",contextId:sourceContext?.contextId||entry.contextId||null};
  const token=++generation.current;
  resolveController.current?.abort();
  const controller=new AbortController(),signal=controller.signal;
  resolveController.current=controller;
  const current=()=>token===generation.current&&!signal.aborted;
  playbackWatchdog.current.clear();
  runtime.current.status="resolving";
  // Keep the element in its media session while looking up the next occurrence.
  activeSource.current?.release?.();
  activeSource.current=null;
  runtime.current.track=entry.track;
  runtime.current.currentEntryId=entry.entryId;
  restoredPosition.current=resumeMs;
  setTrack(entry.track);setCurrentEntryId(entry.entryId);setPosition(resumeMs);setDuration(entry.track.durationMs);
  setStatus("resolving");setError(null);
  if(!audio.current.src)void applyAudioTechnology(audioTechnology(r.settings.audioTechnology)).catch(()=>{});
  // Flush the destination position without reading the preceding element's clock.
  lastSnapshot.current=Date.now();
  listeningSync.current?.change(sessionState(r.queue,entry.entryId,resumeMs,sleepUntil.current),true);
  let sourceLookupPending=false,chunkLookupPending=false,partialUrl:string|undefined;

  async function startSource(track:MusicTrack,address:string,fallbackUrl?:string,release?:()=>void){
   const a=audio.current;
   if(!a||!current()){release?.();return;}
   const mode=audioTechnology(runtime.current.settings.audioTechnology);
   const needsGraph=audioEngine.current?.initialized||document.visibilityState!=="hidden"&&mode!=="none";
   if(fallbackUrl&&new URL(fallbackUrl,location.origin).origin!==location.origin){release?.();throw new Error("The fallback audio address is invalid.");}
   if(needsGraph&&!address.startsWith("blob:")&&new URL(address,location.origin).origin!==location.origin){
    if(!fallbackUrl){release?.();throw new Error("This recording needs a compatible audio source for your selected sound.");}
    address=fallbackUrl;fallbackUrl=undefined;
   }
   const canonical={...track,audioUrl:address};
   runtime.current.track=canonical;setTrack(canonical);
   updateQueue(runtime.current.queue.map(item=>item.entryId===entry.entryId?{...item,track:canonical}:item),false);
   setDuration(canonical.durationMs);
   if(fallbackUrl===address)fallbackUrl=undefined;
   const source:ActivePlaybackSource={token,fallbackUrl,used:false,recoveryAttempt,recoveryPositionMs:resumeMs,skipDeviceAudio,progressive:new URL(address,location.href).pathname.startsWith("/_sakura/audio/"),transport:0,release};
   activeSource.current=source;
   runtime.current.status="buffering";setStatus("buffering");
   attachPlaybackSource(a,address,token);
   // Initiate the media transport even if WebKit leaves AudioContext.resume pending.
   void applyAudioTechnology(mode).catch(()=>{});
   playbackWatchdog.current.arm();
   try{await playAttachedAudio(source);}catch(error){
    if(current()&&!holdBlockedPlayback(error)&&!playbackFallback.current())throw error;
   }
  }

  try{
   const prepared=preparedQueueAudio.current.get(entry.entryId);
   if(prepared?.accountId===owner){
    if(!refreshSource&&(navigator.onLine!==false||prepared.url.startsWith("blob:"))){
     preparedQueueAudio.current.delete(entry.entryId);
     await startSource(prepared.track,prepared.url,prepared.fallbackUrl,()=>releaseQueueAudio(prepared));return;
    }
    releaseQueueAudio(prepared);preparedQueueAudio.current.delete(entry.entryId);
   }
   // Direct native streaming can start in the media event when the page is
   // hidden. The audio pipeline does not have to wake the tab for every range.
   const planned=nextStream.current;
   const ready=readyPlaybackFor(entry.track);
   const warmed=planned?.accountId===owner&&planned.entryId===entry.entryId?planned.source:undefined;
   const cached=ready?undefined:readySources.current.get(effectiveId(entry.track));
   const now=Date.now();
   const resolved=[warmed,cached].find(source=>source&&now-source.resolvedAt<4*60_000);
   const stream=resolved??(ready?{...ready,track:entry.track}:undefined);
   const backgroundOnline=()=>document.visibilityState==="hidden"&&navigator.onLine!==false&&!entry.localOnly;
   if(!refreshSource&&stream&&backgroundOnline()&&!hasCompleteAudio(entry)){
    await startSource(stream.track,stream.url,stream.fallbackUrl);return;
   }
   // Synchronous handoffs above let load() retire the old media. Pause here
   // before yielding so a slow lookup cannot keep playing the old song.
   audio.current?.pause();
   const localId=effectiveId(entry.track);
   const local=skipDeviceAudio?undefined:await localRead<OfflineAudio>(owner,"audio:"+localId).catch(()=>undefined);
   if(!current())return;
   const complete=validOfflineAudio(local)&&local.track.id===localId&&(!entry.localOnly||local.requested!==false);
   if(complete){
    const address=URL.createObjectURL(local.blob);
    await startSource(local.track,address,undefined,()=>URL.revokeObjectURL(address));
    return;
   }
   if(entry.localOnly)throw new Error("This song is no longer saved on this device. Choose another downloaded song.");
   let result:Resolved;
   if(navigator.onLine===false){
    const managed=managerFor(owner);await managed.hydrated;
    if(!current())return;
    const partial=await managed.manager.getPartial(localId);
    if(!partial)throw new Error("This song is not saved on this device. Choose a downloaded song.");
    const fallback="/api/v2/recordings/"+localId+"/audio?assetId="+encodeURIComponent(partial.fingerprint.assetId);
    result={track:{...entry.track,id:localId},url:fallback,fallbackUrl:fallback,...partial.fingerprint,resolvedAt:Date.now()};
   }else{
    sourceLookupPending=true;
    result=!refreshSource&&warmed&&Date.now()-warmed.resolvedAt<4*60_000?warmed:await resolve(entry.track,signal,{refresh:refreshSource});
    sourceLookupPending=false;
   }
   if(!current())return;
   if(backgroundOnline()||skipDeviceAudio){await startSource(result.track,result.url,result.fallbackUrl);return;}
   const managed=managerFor(owner);await managed.hydrated;
   if(!current())return;
   managed.manager.setPriorities(upcomingQueue(runtime.current.queue,runtime.current.currentEntryId).map(item=>effectiveId(item.track)),result.track.id);
   let released=false;
   const release=()=>{released=true;if(ownedUrl)revokePartialPlaybackUrl(ownedUrl);};
   const ownedUrl=await partialPlaybackUrl(owner,result,(offset,rangeSignal,opening)=>{
    if(released||activeAccountId.current!==owner||!current()&&activeSource.current?.release!==release)return Promise.reject(new DOMException("Playback stopped","AbortError"));
    return opening?managed.manager.ensureOpeningChunk(result.track.id,rangeSignal,offset):managed.manager.ensureChunk(result.track.id,offset,rangeSignal);
   });
   partialUrl=ownedUrl;
   if(!current())return;
   if(partialUrl){
    void managed.manager.enqueue(result.track,{mode:"playback",requested:false}).catch(()=>{});
    runtime.current.status="buffering";setStatus("buffering");
    chunkLookupPending=true;
    await managed.manager.ensurePlaybackOpening(result.track.id,signal);
    await managed.manager.warmPlaybackPosition(result.track.id,resumeMs,result.track.durationMs,signal);
    chunkLookupPending=false;
   }
   if(!current())return;
   partialUrl=undefined;
   await startSource(result.track,ownedUrl||result.url,result.fallbackUrl,ownedUrl?release:undefined);
  }catch(e){
   if(!current()||expireSleep())return;
   const name=(e instanceof Error||e instanceof DOMException)?e.name:"";
   const deviceAudio=usingDeviceAudio();
   const retryable=!["NotAllowedError","AbortError","DownloadIntegrityError","NotSupportedError"].includes(name)&&["connection","offline","busy"].includes(userIssue(e,"playback").kind);
   if(deviceAudio&&name!=="AbortError"&&retryDeviceAudio())return;
   const failedDeviceAudio=deviceAudio||skipDeviceAudio;
   if(name!=="AbortError"&&(failedDeviceAudio||retryable&&(navigator.onLine===false||document.visibilityState==="hidden"))&&continueWithCachedAudio(failedDeviceAudio))return;
   if((navigator.onLine===false||["NotSupportedError","DownloadIntegrityError"].includes(name))&&skipFailedAutomatic(e))return;
   if((recoveryAttempt>0||sourceLookupPending||chunkLookupPending||!!activeSource.current)&&retryable&&recoverPlayback(recoveryAttempt,skipDeviceAudio))return;
   if(skipFailedAutomatic(e))return;
   stopPlaybackTransport();runtime.current.status="error";setStatus("error");setError(userMessage(e,"playback"));
  }finally{if(partialUrl)revokePartialPlaybackUrl(partialUrl);}
 }
 const queueLyricsReady=status==="buffering"||status==="playing";
 useEffect(()=>{
  if(!account?.id||preparingTrack||!queueLyricsReady||offline||navigator.onLine===false||document.visibilityState==="hidden")return;
  const connection=(navigator as Navigator&{connection?:{saveData?:boolean;effectiveType?:string}}).connection;
  if(connection?.saveData||connection?.effectiveType&&connection.effectiveType!=="4g")return;
  const upcoming=repeat!=="one"?plannedQueueAudio()[0]:undefined;if(!upcoming)return;
  const controller=new AbortController(),hidden=()=>{if(document.visibilityState==="hidden")controller.abort();};void prefetchLyrics(upcoming.track,controller.signal).catch(()=>{});
  void prefetchPreferredReadings(upcoming.track,settings,controller.signal,account.id).catch(()=>{});
  document.addEventListener("visibilitychange",hidden);
  return()=>{controller.abort();document.removeEventListener("visibilitychange",hidden);};
 },[account?.id,queueLyricsReady,currentEntryId,queue,offline,preparingTrack,shuffle,repeat,settings.japaneseReading,settings.lyricReading,settings.audioQuality]);
 function releaseQueueAudio(item:PreparedQueueAudio){if(item.release)item.release();else{URL.revokeObjectURL(item.url);revokePartialPlaybackUrl(item.url);}}
 function storePreparedQueueAudio(entryId:string,item:PreparedQueueAudio){const previous=preparedQueueAudio.current.get(entryId);if(previous&&previous!==item)releaseQueueAudio(previous);preparedQueueAudio.current.set(entryId,item);}
 function clearPreparedQueueAudio(){nextStream.current?.controller.abort();nextStream.current=null;for(const controller of primeControllers.current.values())controller.abort();primeControllers.current.clear();for(const item of preparedQueueAudio.current.values())releaseQueueAudio(item);preparedQueueAudio.current.clear();}
 function hasCompleteAudio(entry:QueueEntry){
  const saved=downloadSnapshot.current[effectiveId(entry.track)];
  return saved?.status==="ready"&&(!entry.localOnly||saved.requested!==false);
 }
 function availableOnDevice(entry:QueueEntry){
  const prepared=preparedQueueAudio.current.get(entry.entryId);
  return hasCompleteAudio(entry)||prepared?.accountId===activeAccountId.current&&prepared.url.startsWith("blob:");
 }
 function reserveNext(eligible:(entry:QueueEntry)=>boolean){
  const r=runtime.current;
  if(r.repeat==="all"&&!r.queue.some(entry=>entry.entryId===repeatAnchorEntry.current))repeatAnchorEntry.current=r.currentEntryId;
  return nextPlan.current.reserve({queue:r.queue,currentEntryId:r.currentEntryId,shuffle:r.shuffle,repeat:r.repeat,anchorEntryId:repeatAnchorEntry.current,
   eligible:entry=>!automaticFailed(effectiveId(entry.track))&&eligible(entry),
  });
 }
 function plannedQueueAudio(){
  const r=runtime.current,selected=reserveNext(entry=>navigator.onLine!==false||availableOnDevice(entry));
  const entries=selected?[selected,...upcomingQueue(r.queue,r.currentEntryId)]:upcomingQueue(r.queue,r.currentEntryId);
  return [...new Map(entries.filter(entry=>entry.entryId!==r.currentEntryId).map(entry=>[entry.entryId,entry])).values()].slice(0,r.settings.audioQuality==="high"?3:2);
 }
 async function primeQueueAudio(){
  const r=runtime.current,owner=r.account?.id,epoch=accountGeneration.current;if(!owner)return;
  const upcoming=plannedQueueAudio(),keep=new Set(upcoming.map(entry=>owner+":"+entry.entryId));
  const connection=(navigator as Navigator&{connection?:{saveData?:boolean;effectiveType?:string}}).connection;
  const eligible=r.status==="playing"&&!pendingHandoff.current;
  const first=upcoming[0],planned=nextStream.current;
  if(eligible&&navigator.onLine!==false){
   if(planned&&(planned.entryId!==first?.entryId||planned.accountId!==owner)){planned.controller.abort();nextStream.current=null;}
   if(first&&!first.localOnly&&r.repeat!=="one"&&!readyPlaybackFor(first.track)&&!hasCompleteAudio(first)&&!nextStream.current){
    const lookup:QueueStream={entryId:first.entryId,accountId:owner,controller:new AbortController()};
    nextStream.current=lookup;
    // Resolve one upcoming address while the page is awake. Audio downloads
    // remain subject to the user's quality and data-saving preferences.
    void resolve(first.track,lookup.controller.signal).then(source=>{if(nextStream.current===lookup)lookup.source=source;}).catch(()=>{});
   }
  }
  const networkEligible=eligible&&navigator.onLine!==false&&document.visibilityState!=="hidden"&&!connection?.saveData&&(!connection?.effectiveType||connection.effectiveType==="4g")&&r.settings.audioQuality!=="data-saver";
  const managed=managerFor(owner);managed.manager.setPriorities(upcoming.map(entry=>effectiveId(entry.track)),r.track?effectiveId(r.track):undefined);
  for(const [key,controller]of primeControllers.current)if(!networkEligible||!keep.has(key)){primeControllers.current.delete(key);controller.abort();}
  for(const [id,value]of preparedQueueAudio.current)if(!keep.has(owner+":"+id)){releaseQueueAudio(value);preparedQueueAudio.current.delete(id);}
  if(!eligible)return;
  await Promise.allSettled(upcoming.map(async(entry,index)=>{
   const key=owner+":"+entry.entryId,recording=effectiveId(entry.track),removalVersion=audioRemovalVersion.current.get(recording)||0;
   if(preparedQueueAudio.current.has(entry.entryId)||primeControllers.current.has(key)||removeJobs.current.has(owner+":"+recording))return;
   const controller=new AbortController(),signal=controller.signal;primeControllers.current.set(key,controller);
   try{
    let local=await localRead<OfflineAudio>(owner,"audio:"+recording).catch(()=>undefined);signal.throwIfAborted();
    if(entry.localOnly&&(!validOfflineAudio(local)||local.requested===false))return;
    if(!validOfflineAudio(local)){
     if(!networkEligible)return;
     await managed.hydrated;signal.throwIfAborted();if(epoch!==accountGeneration.current)return;
     await managed.manager.enqueueSpeculative({...entry.track,id:recording},{signal,priority:55-index});signal.throwIfAborted();
     local=await localRead<OfflineAudio>(owner,"audio:"+effectiveId(entry.track)).catch(()=>undefined);signal.throwIfAborted();
    }
    if(epoch!==accountGeneration.current||activeAccountId.current!==owner||removalVersion!==(audioRemovalVersion.current.get(recording)||0)||removeJobs.current.has(owner+":"+recording)||!plannedQueueAudio().some(item=>item.entryId===entry.entryId)||!validOfflineAudio(local)||local.track.id!==effectiveId(entry.track))return;
    if(!preparedQueueAudio.current.has(entry.entryId))storePreparedQueueAudio(entry.entryId,{accountId:owner,track:local.track,url:URL.createObjectURL(local.blob)});
   }finally{if(primeControllers.current.get(key)===controller)primeControllers.current.delete(key);}
  }));
 }
 async function fillAutoplay(){
  const r=runtime.current,owner=r.account?.id;if(expireSleep()||!owner||!r.track||r.repeat!=="off"||smartQueuePending.current||pendingHandoff.current||!["playing","buffering","resolving"].includes(r.status)||!needsAutoplay(r.queue,r.currentEntryId))return;if(autoplayRequest.current)return autoplayRequest.current;const retryKey=JSON.stringify([owner,r.currentEntryId,r.queue.map(entry=>entry.entryId),settingsVersion.current,tasteVersion.current]);if(!autoplayRetry.current.ready(retryKey))return;
  const epoch=accountGeneration.current,choice=playbackChoiceVersion.current,run=++autoplayRun.current;
  const operation=(async()=>{let candidates:MusicTrack[]=[],localOnly=navigator.onLine===false||r.queue.find(entry=>entry.entryId===r.currentEntryId)?.localOnly===true;
   if(!localOnly)try{const result=await accountJson<{tracks?:Record<string,unknown>[]}>("/api/v2/smart-queue",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({scope:"all",limit:32})},"playback",owner);candidates=(result.tracks||[]).map(musicTrack);}catch{localOnly=true;}
   if(localOnly||!candidates.length){const local=await savedAudioMetadata(owner).catch(()=>[]);candidates=planLocalQueue(local.filter(item=>item.requested!==false).map(item=>item.track),{likedIds:[...likedRef.current],settings:runtime.current.settings,history:tasteEvidence.current.history,feedback:tasteEvidence.current.feedback,limit:32,seed:owner+":"+run});localOnly=true;}
   if(epoch!==accountGeneration.current||activeAccountId.current!==owner||choice!==playbackChoiceVersion.current||runtime.current.repeat!=="off"||smartQueuePending.current||!runtime.current.track||!["playing","buffering","resolving"].includes(runtime.current.status)||expireSleep())return;
   candidates=candidates.filter(track=>!automaticFailed(effectiveId(track)));
   const next=appendAutoplay(runtime.current.queue,runtime.current.currentEntryId,candidates,effectiveId,cryptoId,{localOnly,allowReplay:true});if(next!==runtime.current.queue){autoplayRetry.current.success(retryKey);updateQueue(next);}else autoplayRetry.current.empty(retryKey);
  })();autoplayRequest.current=operation;try{await operation;}finally{if(autoplayRequest.current===operation)autoplayRequest.current=null;}
 }
 continuationRef.current=()=>{void fillAutoplay().catch(()=>{});void primeQueueAudio().catch(()=>{});};
 useEffect(()=>{if(status==="playing"||status==="buffering")continuationRef.current();else void primeQueueAudio().catch(()=>{});},[account?.id,currentEntryId,status,queue,offline,repeat,shuffle,preparingTrack,settings.audioQuality]);
 useEffect(()=>{
  const change=()=>{void primeQueueAudio().catch(()=>{});};
  const connection=(navigator as Navigator&{connection?:EventTarget}).connection;
  document.addEventListener("visibilitychange",change);window.addEventListener("offline",change);window.addEventListener("online",change);connection?.addEventListener?.("change",change);
  return()=>{document.removeEventListener("visibilitychange",change);window.removeEventListener("offline",change);window.removeEventListener("online",change);connection?.removeEventListener?.("change",change);};
 },[]);
 function updateQueue(entries:QueueEntry[],persist=true){runtime.current.queue=entries;setQueue(entries);downloadManager.current?.manager.setPriorities(upcomingQueue(entries,runtime.current.currentEntryId).map(entry=>effectiveId(entry.track)),runtime.current.track?effectiveId(runtime.current.track):undefined);if(persist)saveListening();}
 function saveParkedPicks(owner:string,picks:QueueEntry[]){parked.current=picks;setParkedPicks(picks);parkedWrites.current=parkedWrites.current.catch(()=>{}).then(()=>localWrite(owner,"smart-parked-picks",picks));void parkedWrites.current.catch(error=>{if(activeAccountId.current===owner)reportError(error,"save");});}
 function restoreParkedPicks(){const owner=activeAccountId.current;if(!owner||!parked.current.length)return;let next=runtime.current.queue;const existing=new Set(next.map(entry=>effectiveId(entry.track))),waiting:QueueEntry[]=[];let added=0;for(const entry of parked.current){if(existing.has(effectiveId(entry.track)))continue;if(next.length>=80){waiting.push(entry);continue;}next=appendManual(next,runtime.current.currentEntryId,{...entry,localOnly:false});existing.add(effectiveId(entry.track));added++;}updateQueue(next);saveParkedPicks(owner,waiting);notify(added?`${added} of your picks are back in the queue.`:"Your queue is full. Remove a song to add your picks.");}
 async function smartQueue(options:SmartQueueOptions={}) {
  const r=runtime.current,owner=r.account?.id;if(!owner||activeAccountId.current!==owner)return;if(smartQueuePending.current)return;
  const operation=++smartQueueRequest.current,epoch=accountGeneration.current,playback=generation.current,queueBefore=r.queue,preferencesBefore=settingsVersion.current,tasteBefore=tasteVersion.current;
  smartController.current?.abort();const controller=new AbortController();smartController.current=controller;smartQueuePending.current=true;setSmartQueueBusy(true);
  const current=()=>operation===smartQueueRequest.current&&epoch===accountGeneration.current&&activeAccountId.current===owner&&preferencesBefore===settingsVersion.current;
  const scope=options.scope||"all";
  try{
   let candidates:MusicTrack[]=[],reason="",readyLocalIds=new Set<string>();const localOnly=navigator.onLine===false||scope==="downloads";
   if(localOnly){const local=await savedAudioMetadata(owner);if(!current())return;const selected=options.tracks?new Set(options.tracks.map(effectiveId)):null;candidates=local.filter(item=>item.requested!==false&&(!selected||selected.has(item.track.id))&&(scope!=="liked"||likedRef.current.has(item.track.id))).map(item=>item.track);}
   else if(scope=="collection"){
    const selected=await indexRecordingBatch((options.tracks||[]).slice(0,2000),{accountId:owner,signal:controller.signal,
     known:song=>{const id=effectiveId(song);return readySources.current.get(id)?.track||(isUuid(id)?{...song,id}:undefined);},
     request:(path,init)=>accountJson(path,init,"playback",owner),
     onIndexed:async pairs=>{if(!current()){controller.abort();throw new DOMException("The soundtrack changed","AbortError");}let changed=false;for(const {original,canonical}of pairs){const key=aliasKey(original);if(aliases.current[key]!==canonical.id){aliases.current[key]=canonical.id;changed=true;}}if(changed){setAliasesRevision(version=>version+1);await localWrite(owner,"aliases",{...aliases.current});}},
    });if(!current())return;candidates=[...new Map(selected.map(track=>[track.id,track])).values()];
   }
   if((scope==="downloads"||scope==="collection"||localOnly)&&!candidates.length){notify(localOnly?"Download songs on this device to make an offline soundtrack.":"Add a few songs to this collection to make a queue.");return;}
   const selectedIds=scope==="collection"?new Set(candidates.map(effectiveId)):null;
   if(navigator.onLine!==false){
    try{const data=await accountJson<{tracks:Record<string,unknown>[];reason?:string;taste?:LocalTasteEvidence}>("/api/v2/smart-queue",{method:"POST",signal:controller.signal,headers:{"Content-Type":"application/json"},body:JSON.stringify({scope,limit:24,...(scope==="downloads"||scope==="collection"?{recordingIds:candidates.slice(0,2000).map(track=>track.id)}:{})})},"playback",owner);
     if(!current())return;candidates=(data.tracks||[]).map(musicTrack).filter(track=>!selectedIds||selectedIds.has(effectiveId(track)));reason=data.reason||"Your next songs, chosen from your listening.";
     if(tasteBefore===tasteVersion.current&&data.taste&&Array.isArray(data.taste.history)&&Array.isArray(data.taste.feedback)){tasteEvidence.current={history:data.taste.history.slice(0,500),feedback:data.taste.feedback};saveTasteEvidence(owner);}
    }catch(error){if(!current())return;if(scope!=="downloads"||!["connection","offline","busy"].includes(userIssue(error,"playback").kind))throw error;candidates=planLocalQueue(candidates,{likedIds:[...likedRef.current],settings:r.settings,history:tasteEvidence.current.history,feedback:tasteEvidence.current.feedback,limit:24});}
   }else candidates=planLocalQueue(candidates,{likedIds:[...likedRef.current],settings:r.settings,history:tasteEvidence.current.history,feedback:tasteEvidence.current.feedback,limit:24,seed:owner+":"+new Date().toISOString().slice(0,10)});
   if(!current())return;
   // A download can be removed while the suggestion request is in flight.
   if(localOnly){const local=await savedAudioMetadata(owner);if(!current())return;const ready=new Map(local.filter(item=>item.requested!==false).map(item=>[item.track.id,item.track]));readyLocalIds=new Set(ready.keys());candidates=candidates.filter(track=>ready.has(effectiveId(track))).map(track=>ready.get(effectiveId(track))!);reason="A soundtrack from the songs saved on this device.";}
   if(!candidates.length){notify("No songs match these recommendations yet. Adjust your preferences or add more music.");return;}
   // New playback or manual queue edits take precedence over a delayed request.
   if(playback!==generation.current||queueBefore!==runtime.current.queue){notify("Your listening changed. Select the soundtrack action again to use your current queue.");return;}
   if(options.append){const next=smartContinuation(runtime.current.queue,candidates,effectiveId,cryptoId,80,localOnly).map((entry,index)=>index<runtime.current.queue.length?entry:{...entry,context:"smart-"+scope});const added=next.length-runtime.current.queue.length;if(!added){notify(runtime.current.queue.length>=80?"Your queue is full. Remove a song before adding more.":"These suggestions are already in your queue.");return;}updateQueue(next);notify(`${added} songs added to your queue. ${reason}`);}
   else{
    const allManual=upcomingQueue(runtime.current.queue,runtime.current.currentEntryId).filter(entry=>entry.priority==="manual"),waiting=localOnly?allManual.filter(entry=>!readyLocalIds.has(effectiveId(entry.track))):[],manual=localOnly?allManual.filter(entry=>readyLocalIds.has(effectiveId(entry.track))).map(entry=>({...entry,localOnly:true})):allManual,manualIds=new Set(manual.map(entry=>effectiveId(entry.track)));
    const combinedWaiting=[...new Map([...parked.current,...waiting].map(entry=>[entry.entryId,entry])).values()];if(combinedWaiting.length>2000){notify("Bring back some of your kept picks before starting another offline soundtrack.");return;}const ordered=candidates.filter(track=>!manualIds.has(effectiveId(track)));if(!ordered.length){notify("Your picks are already waiting in the queue.");return;}if(manual.length>=80){notify("Your queue is full. Remove a song before starting a soundtrack.");return;}
    const entries:QueueEntry[]=ordered.slice(0,80-manual.length).map(track=>({entryId:cryptoId(),track,priority:"automatic" as const,context:"smart-"+scope,...(localOnly?{localOnly:true}:{})}));entries.splice(1,0,...manual);if(waiting.length){saveParkedPicks(owner,combinedWaiting);reason+=` ${waiting.length} of your picks are kept for later in the queue.`;}if(runtime.current.repeat==="all")repeatAnchorEntry.current=entries[0].entryId;updateQueue(entries,false);void startEntry(entries[0],0,0,{context:"smart-"+scope});notify(reason);
   }
  }finally{if(smartController.current===controller)smartController.current=null;if(operation===smartQueueRequest.current&&epoch===accountGeneration.current&&activeAccountId.current===owner){smartQueuePending.current=false;setSmartQueueBusy(false);}}
 }
 function play(t:MusicTrack,list?:MusicTrack[],source?:{context:string;contextId?:string}){pendingHandoff.current?.abort();automaticFailures.current=0;automaticPlaybackEntry.current=null;playbackChoiceVersion.current++;const r=runtime.current;if(r.track&&effectiveId(r.track)===effectiveId(t)){if(r.repeat==="all")repeatAnchorEntry.current=r.currentEntryId;
  if(list){const index=r.queue.findIndex(e=>e.entryId===r.currentEntryId),past=r.queue.slice(0,index+1),manual=upcomingQueue(r.queue,r.currentEntryId).filter(e=>e.priority==="manual"),at=list.findIndex(song=>effectiveId(song)===effectiveId(t));const context=[...new Map(list.slice(at+1).map(song=>[effectiveId(song),song])).values()].filter(song=>!manual.some(e=>effectiveId(e.track)===effectiveId(song))).map(song=>({entryId:cryptoId(),track:song,priority:"automatic" as const,...source}));updateQueue([...past,...manual,...context]);}
  if(["resolving","buffering","playing"].includes(r.status))return;togglePlay();return;
 }let entries:QueueEntry[];let entry:QueueEntry;
  const oldIndex=r.queue.findIndex(item=>item.entryId===r.currentEntryId);const past=r.queue.slice(0,Math.max(0,oldIndex+1));
  if(list){entries=[...new Map(list.map(track=>[effectiveId(track),track])).values()].map(track=>({entryId:cryptoId(),track,priority:"automatic",...source}));entry=entries.find(e=>effectiveId(e.track)===effectiveId(t))||{entryId:cryptoId(),track:t,priority:"automatic",...source};if(!entries.includes(entry))entries.unshift(entry);const manual=upcomingQueue(r.queue,r.currentEntryId).filter(item=>item.priority==="manual");entries.splice(entries.indexOf(entry)+1,0,...manual);entries=[...past,...entries];}
  else{entry=upcomingQueue(r.queue,r.currentEntryId).find(e=>effectiveId(e.track)===effectiveId(t))||{entryId:cryptoId(),track:t,priority:"automatic",...source};const upcoming=upcomingQueue(r.queue,r.currentEntryId).filter(e=>e.entryId!==entry.entryId);entries=[...past,entry,...upcoming];}
  if(r.repeat==="all")repeatAnchorEntry.current=entry.entryId;updateQueue(entries,false);void startEntry(entry,0,0,source);
 }
 function playQueueEntry(entryId:string){playbackChoiceVersion.current++;const entry=runtime.current.queue.find(e=>e.entryId===entryId);if(entry){if(runtime.current.repeat==="all")repeatAnchorEntry.current=entry.entryId;void startEntry(entry);}}
 function prepareAutomatic(id:string){const managed=downloadManager.current;if(managed&&downloadSnapshot.current[id]?.requested===false)void managed.manager.prepare(id).catch(()=>{});}
 function stopPlaybackTransport(){cancelPlaybackRecovery();const a=audio.current,position=playbackPosition()||0;flushListen();restoredPosition.current=position;setPosition(position);if(runtime.current.track)prepareAutomatic(effectiveId(runtime.current.track));playbackWatchdog.current.clear();activeSource.current?.release?.();activeSource.current=null;a?.pause();if(a){a.removeAttribute("src");a.load();}}
 function setSystemPlaybackState(state:MediaSessionPlaybackState){
  const session=navigator.mediaSession;
  if(session&&session.playbackState!==state)session.playbackState=state;
 }
 function setSystemMediaActions(handler:MediaSessionActionHandler|null){
  const session=navigator.mediaSession;
  if(!session)return;
  for(const action of Object.keys(mediaActions.current) as MediaSessionAction[]){
   try{session.setActionHandler(action,handler);}catch{/* Some browsers expose only a subset of actions. */}
  }
 }
 function cancelPendingHandoff(){
  const planned=nextStream.current;
  if(planned&&!planned.source){planned.controller.abort();nextStream.current=null;}
  pendingHandoff.current?.abort();pendingHandoff.current=null;setPreparingTrack(null);
 }
 function pause(explicit=true,releaseSource=false){
  playbackChoiceVersion.current++;
  collectAudible();cancelPlaybackRecovery();playbackWatchdog.current.clear();
  cancelPendingHandoff();
  const a=audio.current,source=activeSource.current,pending=pendingMediaRestore.current;
  const position=playbackPosition(),token=++generation.current;
  resolveController.current?.abort();
  a?.pause();flushListen();
  if(source&&a?.src&&!releaseSource){
   source.token=token;source.transport++;
   if(pending?.address===a.src)pending.token=token;
  }else{
   source?.release?.();activeSource.current=null;
   if(a?.src){a.removeAttribute("src");a.load();}
  }
  restoredPosition.current=position;setPosition(position);
  runtime.current.status="paused";setStatus("paused");setSystemPlaybackState("paused");
  if(runtime.current.track)prepareAutomatic(effectiveId(runtime.current.track));
  saveListening(explicit);
 }
 function holdBlockedPlayback(error:unknown){
  if(!(error instanceof Error||error instanceof DOMException)||error.name!=="NotAllowedError")return false;
  pause(false);
  return true;
 }
 function clearPlaybackSelection(){cancelPlaybackRecovery();generation.current++;resolveController.current?.abort();playbackWatchdog.current.clear();const a=audio.current;flushListen(false,true,runtime.current.status!=="error");if(runtime.current.track)prepareAutomatic(effectiveId(runtime.current.track));revokePartialPlayback();activeSource.current?.release?.();activeSource.current=null;a?.pause();if(a){a.removeAttribute("src");a.load();}repeatAnchorEntry.current=null;restoredPosition.current=0;runtime.current.status="idle";runtime.current.currentEntryId=null;runtime.current.track=null;audible.current={eventId:"",sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:0,context:"direct",contextId:null as string|null};setStatus("idle");setError(null);setCurrentEntryId(null);setTrack(null);setPosition(0);setDuration(0);}

 function resumePlayback(){
  if(expireSleep())return;
  const a=audio.current,r=runtime.current;
  if(pendingQueueAdvance.current===playbackChoiceVersion.current)return;
  if(playbackRecovery.current){playbackRecovery.current.resume(true);return;}
  if(!a||r.status==="idle"||r.status==="resolving"||r.status==="buffering"&&(!a.paused||!activeSource.current)||r.status==="playing"&&!a.paused)return;
  automaticFailures.current=0;automaticPlaybackEntry.current=null;playbackChoiceVersion.current++;
  const source=activeSource.current;
  if(a.src&&source&&r.status!=="error"&&!a.error){
   if(a.ended){a.currentTime=0;restoredPosition.current=0;setPosition(0);}
   if(audible.current.terminal){
    audible.current={...audible.current,eventId:cryptoId(),sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:a.currentTime};
   }
   beginClientJourney("playback");
   void applyAudioTechnology(audioTechnology(r.settings.audioTechnology)).catch(()=>{});
   const attached=activeSource.current;
   if(!attached)return;
   r.status="buffering";setStatus("buffering");saveListening();
   const token=generation.current;
   playbackWatchdog.current.arm();
   void playAttachedAudio(attached).catch(error=>{
    if(attached!==activeSource.current||token!==generation.current||holdBlockedPlayback(error))return;
    if(playbackFallback.current())return;
    const deviceAudio=usingDeviceAudio();
    if(deviceAudio&&retryDeviceAudio())return;
    if((deviceAudio||navigator.onLine===false||document.visibilityState==="hidden")&&continueWithCachedAudio(deviceAudio))return;
    if(!deviceAudio&&recoverPlayback(attached.recoveryAttempt,attached.skipDeviceAudio))return;
    stopPlaybackTransport();runtime.current.status="error";setStatus("error");setError(userMessage(error,"playback"));
   });
  }else if(r.track){
   const entry=r.queue.find(e=>e.entryId===r.currentEntryId);
   if(entry)void startEntry(entry,restoredPosition.current);
   else play(r.track);
  }
 }
 function togglePlay(){
  if(["playing","buffering","resolving"].includes(runtime.current.status))pause();
  else resumePlayback();
 }
 function automaticFailed(id:string){const stamp=failedAutomatic.current.get(id);if(stamp===undefined)return false;if(Date.now()-stamp<600000)return true;failedAutomatic.current.delete(id);return false;}
 function skipFailedAutomatic(error:unknown):boolean{
  const r=runtime.current,entry=r.queue.find(item=>item.entryId===r.currentEntryId),name=(error instanceof Error||error instanceof DOMException)?error.name:"",issue=userIssue(error,"playback");
  if(!entry||entry.priority==="manual"&&navigator.onLine!==false||automaticPlaybackEntry.current!==entry.entryId||r.repeat==="one"||["NotAllowedError","AbortError"].includes(name)||["session","storage","validation"].includes(issue.kind)||automaticFailures.current>=MAX_AUTOMATIC_FAILURES||expireSleep())return false;
  if(!upcomingQueue(r.queue,r.currentEntryId).some(item=>item.priority==="manual"||!automaticFailed(effectiveId(item.track)))&&!needsAutoplay(r.queue,r.currentEntryId))return false;
  automaticFailures.current++;const id=effectiveId(entry.track);failedAutomatic.current.set(id,Date.now());readySources.current.delete(id);
  for(const [entryId,value]of preparedQueueAudio.current)if(effectiveId(value.track)===id){releaseQueueAudio(value);preparedQueueAudio.current.delete(entryId);}
  stopPlaybackTransport();runtime.current.status="error";setStatus("error");setError(null);
  const current=r.queue.findIndex(item=>item.entryId===r.currentEntryId);updateQueue(r.queue.filter((item,index)=>index<=current||item.priority==="manual"||!automaticFailed(effectiveId(item.track))),false);
  nextRef.current();return true;
 }
 function usingDeviceAudio(){return !!activeSource.current&&audio.current?.src.startsWith("blob:")===true;}
 function retryDeviceAudio(){
  const r=runtime.current;
  if(navigator.onLine===false||r.queue.find(entry=>entry.entryId===r.currentEntryId)?.localOnly)return false;
  return recoverPlayback(activeSource.current?.recoveryAttempt??0,true);
 }
 function startNextEntry(target:QueueEntry,automatic:boolean){
  const r=runtime.current,upcoming=upcomingQueue(r.queue,r.currentEntryId);
  if(r.shuffle&&target.priority!=="manual"&&upcoming.length&&target.entryId!==upcoming[0].entryId&&upcoming.some(entry=>entry.entryId===target.entryId)){
   updateQueue(reorderUpcoming(r.queue,r.currentEntryId,target.entryId,upcoming[0].entryId));
  }
  void startEntry(target,0,0,undefined,automatic);
 }
 function continueWithCachedAudio(failedDeviceAudio:boolean){
  const r=runtime.current;
  if(!r.track||r.repeat==="one")return false;
  const recording=effectiveId(r.track);
  const target=reserveNext(entry=>effectiveId(entry.track)!==recording&&availableOnDevice(entry));
  if(!target)return false;
  if(failedDeviceAudio)failedAutomatic.current.set(recording,Date.now());
  playbackChoiceVersion.current++;
  stopPlaybackTransport();startNextEntry(target,true);
  return true;
 }
 function next(){
  autoplayRetry.current.clear();if(expireSleep())return;const choice=++playbackChoiceVersion.current,epoch=accountGeneration.current,r=runtime.current,owner=r.account?.id;if(!owner||!r.queue.length)return;
  let offlineIds:Set<string>|null=null;
  const valid=()=>choice===playbackChoiceVersion.current&&epoch===accountGeneration.current&&!expireSleep();
  const requestedIds=new Set<string>();
  const savedFor=(entry:QueueEntry)=>availableOnDevice(entry)||offlineIds?.has(effectiveId(entry.track))===true&&(!entry.localOnly||requestedIds.has(effectiveId(entry.track)));
  const select=(local?: (entry:QueueEntry)=>boolean)=>reserveNext(entry=>navigator.onLine!==false||(local?local(entry):offlineIds===null||savedFor(entry)));
  const start=(target:QueueEntry)=>{if(valid())startNextEntry(target,target.priority!=="manual"||navigator.onLine===false);};
  // If the hidden page already holds complete audio, switch during the media
  // event instead of waiting for IndexedDB to classify the rest of the queue.
  const first=select(document.visibilityState==="hidden"?availableOnDevice:undefined);
  if(first&&(navigator.onLine!==false||availableOnDevice(first))){start(first);return;}
  if(runtime.current.status!=="playing"||!audio.current?.src||audio.current.paused){runtime.current.status="buffering";setStatus("buffering");}
  pendingQueueAdvance.current=choice;
  void(async()=>{
   if(navigator.onLine===false){const saved=await savedAudioMetadata(owner);if(!valid())return;offlineIds=new Set(saved.map(item=>item.track.id));for(const item of saved)if(item.requested!==false)requestedIds.add(item.track.id);const current=runtime.current.queue.findIndex(item=>item.entryId===runtime.current.currentEntryId),unavailable=runtime.current.queue.slice(current+1).filter(entry=>entry.priority!=="manual"&&!savedFor(entry));
    if(unavailable.length){const kept=[...new Map([...parked.current,...unavailable].map(entry=>[entry.entryId,entry])).values()];if(kept.length>2000){notify("Bring back some of your kept picks before continuing this offline queue.");pause(false);return;}saveParkedPicks(owner,kept);}
    updateQueue(runtime.current.queue.filter((entry,index)=>index<=current||entry.priority==="manual"||savedFor(entry)),false);}
   if(!valid())return;let target=select();
   if(!target&&runtime.current.repeat!=="all"){await fillAutoplay();if(!valid())return;target=select();if(!target){await fillAutoplay();if(!valid())return;target=select();}}
   if(!valid())return;if(target)start(target);else pause(false);
  })().catch(()=>{if(valid())pause(false);}).finally(()=>{if(pendingQueueAdvance.current===choice)pendingQueueAdvance.current=null;});
 }
 nextRef.current=next;
 function previous(){
  const r=runtime.current,owner=r.account?.id,selected=r.currentEntryId;
  if(!owner||!r.track||expireSleep())return;
  const previousIndex=()=>runtime.current.queue.findIndex(entry=>entry.entryId===selected)-1;
  const entry=r.queue[previousIndex()];
  if(!entry){seek(0);return;}
  const advancing=pendingQueueAdvance.current===playbackChoiceVersion.current&&r.status==="buffering";
  const choice=++playbackChoiceVersion.current,epoch=accountGeneration.current;
  if(navigator.onLine!==false||availableOnDevice(entry)){void startEntry(entry);return;}
  const current=()=>choice===playbackChoiceVersion.current&&epoch===accountGeneration.current&&selected===runtime.current.currentEntryId&&!expireSleep();
  const restart=()=>{if(advancing&&runtime.current.status==="buffering")pause(false);seek(0);};
  void(async()=>{
   const saved=new Map((await savedAudioMetadata(owner).catch(()=>[])).map(item=>[item.track.id,item]));
   if(!current())return;
   const earlier=runtime.current.queue.slice(0,previousIndex()+1).reverse();
   const target=earlier.find(entry=>{
    const local=saved.get(effectiveId(entry.track));
    return navigator.onLine!==false||availableOnDevice(entry)||local&&(!entry.localOnly||local.requested!==false);
   });
   if(target){void startEntry(target);return;}
   const nearest=earlier[0];
   if(!nearest||nearest.localOnly){restart();return;}
   const managed=managerFor(owner);
   await managed.hydrated;
   const partial=await managed.manager.getPartial(effectiveId(nearest.track));
   if(!current())return;
   if((partial||navigator.onLine!==false)&&runtime.current.queue[previousIndex()]?.entryId===nearest.entryId)void startEntry(nearest);
   else restart();
  })().catch(()=>{if(current())restart();});
 }
 function seek(ms:number){if(pendingQueueAdvance.current===playbackChoiceVersion.current&&runtime.current.status==="buffering")pause(false);pendingHandoff.current?.abort();playbackChoiceVersion.current++;const a=audio.current;const bounded=boundedSeekPosition(ms,runtime.current.track?.durationMs||0,a?.src&&activeSource.current?a.duration*1000:0);restoredPosition.current=bounded;if(activeSource.current)activeSource.current.recoveryPositionMs=bounded;if(pendingMediaRestore.current?.token===generation.current)pendingMediaRestore.current.positionMs=bounded;setPosition(bounded);if(a?.src&&activeSource.current&&Number.isFinite(a.duration)){collectAudible();a.currentTime=Math.min(bounded/1000,a.duration);audible.current.last=performance.now();audible.current.media=a.currentTime;}saveListening();}
 function setVolume(v:number){if(!Number.isFinite(v))return;collectAudible();const bounded=Math.max(0,Math.min(1,v));runtime.current.volume=bounded;setVolumeState(bounded);if(audioEngine.current){audioEngine.current.setVolume(bounded);if(audioEngine.current.requiresVolumeGraph)void applyAudioTechnology(audioTechnology(runtime.current.settings.audioTechnology)).catch(error=>notify(error instanceof Error?error.message:"Volume could not be changed. Tap play to try again."));}else if(audio.current)audio.current.volume=bounded;void updateSettings({volume:bounded}).catch(e=>reportError(e,"save"));}
 function setShuffle(value:boolean){runtime.current.shuffle=value;setShuffleState(value);void updateSettings({shuffle:value}).catch(e=>reportError(e,"save"));}
 function setRepeat(value:"off"|"one"|"all"){if(value==="all"&&runtime.current.repeat!=="all"){pendingHandoff.current?.abort();pendingHandoff.current=null;setPreparingTrack(null);playbackChoiceVersion.current++;}repeatAnchorEntry.current=value==="all"?runtime.current.currentEntryId:null;runtime.current.repeat=value;setRepeatState(value);void updateSettings({repeat:value}).catch(e=>reportError(e,"save"));}
 async function ensureRecording(t:MusicTrack):Promise<MusicTrack>{const signal=new AbortController().signal;return indexFlights.current.run(JSON.stringify([activeAccountId.current,aliasKey(t),t.title,t.artists,t.version,t.durationMs]),signal,()=>indexRecording(t));}
 async function indexRecording(t:MusicTrack):Promise<MusicTrack>{const id=effectiveId(t);const ready=readySources.current.get(id);if(ready)return ready.track;if(isUuid(id))return {...t,id};const owner=activeAccountId.current,epoch=accountGeneration.current;const result=await accountJson<{recording:Record<string,unknown>}>("/api/v2/recordings/index",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reference:t.reference,expected:{title:t.title,artists:t.artists,artistsComplete:t.artistsComplete,version:t.version,durationMs:t.durationMs||undefined}})},"save",owner);if(!result.recording)throw new UserFacingError(responseIssue(502,null,"save"));const canonical={...t,...musicTrack(result.recording)};if(aliases.current[aliasKey(t)]!==canonical.id){aliases.current[aliasKey(t)]=canonical.id;setAliasesRevision(version=>version+1);}if(owner)await localWrite(owner,"aliases",aliases.current).catch(()=>{});if(epoch!==accountGeneration.current)throw new DOMException("Account changed","AbortError");return canonical;}
 async function sendFavoriteIntent(accountId:string,initial:string,intent:FavoriteIntent):Promise<boolean>{
  const epoch=accountGeneration.current,operation=accountId+":"+initial;if(activeAccountId.current!==accountId||navigator.onLine===false||likeJobs.current.has(operation))return false;
  const predecessor=favoriteDeliveries.current[initial];
  if(predecessor&&predecessor.operationId!==intent.operationId){await sendFavoriteIntent(accountId,initial,predecessor);if(epoch!==accountGeneration.current||favoriteDeliveries.current[initial])return false;intent=pendingFavorites.current[initial]||intent;}
  if(likeJobs.current.has(operation))return false;
  likeJobs.current.add(operation);let canonicalKey:string|undefined;
  try{
   const canonical=await ensureRecording(intent.track);if(epoch!==accountGeneration.current||pendingFavorites.current[initial]?.operationId!==intent.operationId&&favoriteDeliveries.current[initial]?.operationId!==intent.operationId)return false;
   const id=canonical.id,key=accountId+":"+id;if(key!==operation){if(likeJobs.current.has(key))return false;likeJobs.current.add(key);canonicalKey=key;}
   if(initial!==id){const next={...pendingFavorites.current};delete next[initial];next[id]={...intent,track:canonical};pendingFavorites.current=next;const liked=new Set(likedRef.current);liked.delete(initial);likedRef.current=favoriteOverlay(liked,pendingFavorites.current,effectiveId);setLiked(likedRef.current);}
   await writeFavoriteDraft(accountId,likedRef.current,pendingFavorites.current,favoriteRevisions.current);
   const dispatched={...intent,track:canonical};await writeFavoriteDelivery(accountId,id,dispatched);if(epoch!==accountGeneration.current)return false;favoriteDeliveries.current={...favoriteDeliveries.current,[id]:dispatched};
   const receipt=await accountJson<{recordingId?:string;liked?:boolean;operationId?:string;accepted?:boolean;revision?:number;conflict?:boolean}>("/api/v2/library",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({recordingId:id,liked:intent.liked,operationId:intent.operationId,baseRevision:intent.baseRevision??0})},"save",accountId);
   if(epoch!==accountGeneration.current)return false;
   if(!receipt||receipt.operationId!==intent.operationId||receipt.accepted!==true||typeof receipt.liked!=="boolean"||receipt.recordingId!==id||!Number.isSafeInteger(receipt.revision)||receipt.revision!<0)throw new UserFacingError(responseIssue(502,null,"save"));
   await acknowledgeFavoriteDraft(accountId,intent.operationId,{recordingId:id,liked:receipt.liked!,revision:receipt.revision!});favoriteRevisions.current=mergeFavoriteRevisions(favoriteRevisions.current,{[id]:receipt.revision!});
   if(epoch!==accountGeneration.current)return false;
   pendingFavorites.current=acknowledgeFavorite(pendingFavorites.current,id,intent.operationId);
   const newer=pendingFavorites.current[id];
   // A later press on this device follows our own receipt, so it uses the
   // confirmed revision instead of conflicting with the operation just sent.
   if(newer&&newer.operationId!==intent.operationId)pendingFavorites.current={...pendingFavorites.current,[id]:{...newer,baseRevision:Math.max(newer.baseRevision??0,receipt.revision!)}};
   const confirmed=new Set(likedRef.current);if(receipt.liked===true)confirmed.add(id);else if(receipt.liked===false)confirmed.delete(id);
   likedRef.current=favoriteOverlay(confirmed,pendingFavorites.current,effectiveId);setLiked(likedRef.current);
   await writeFavoriteDraft(accountId,likedRef.current,pendingFavorites.current,favoriteRevisions.current);
   if(epoch!==accountGeneration.current)return false;await clearFavoriteDelivery(accountId,id,intent.operationId);if(epoch!==accountGeneration.current)return false;const deliveries={...favoriteDeliveries.current};delete deliveries[id];favoriteDeliveries.current=deliveries;
   if(epoch!==accountGeneration.current)return false;invalidateResources(accountId);setNotice(null);if(receipt.conflict&&!pendingFavorites.current[id])notify("This song changed on another device. Its newer library choice was kept.");return !receipt.conflict;
  }finally{if(epoch===accountGeneration.current){likeJobs.current.delete(operation);if(canonicalKey)likeJobs.current.delete(canonicalKey);const id=effectiveId(intent.track),next=pendingFavorites.current[id]||pendingFavorites.current[initial];if(next&&next.operationId!==intent.operationId&&!favoriteDeliveries.current[id]&&!favoriteDeliveries.current[initial])void sendFavoriteIntent(accountId,pendingFavorites.current[id]?id:initial,next).catch(error=>{if(epoch===accountGeneration.current)reportSyncError(error,()=>void syncFavorites(accountId));});}}
 }
 async function toggleLike(t:MusicTrack){
  const owner=runtime.current.account;if(!owner){reportError(new UserFacingError(responseIssue(401,null)));return;}
  const epoch=accountGeneration.current,id=effectiveId(t),stage=owner.id+":"+id;if(favoriteStages.current.has(stage))return;favoriteStages.current.add(stage);
  // Suppress duplicate handlers in this event only. A later gesture must work
  // even if device storage or account sync is still finishing the prior one.
  queueMicrotask(()=>{if(epoch===accountGeneration.current)favoriteStages.current.delete(stage);});
  favoriteVersion.current++;const intent=createFavoriteIntent(owner.id,t,!likedRef.current.has(id),favoriteRevisions.current[id]||0);pendingFavorites.current={...pendingFavorites.current,[id]:intent};
  likedRef.current=favoriteOverlay(likedRef.current,pendingFavorites.current,effectiveId);setLiked(likedRef.current);
  try{await writeFavoriteDraft(owner.id,likedRef.current,pendingFavorites.current,favoriteRevisions.current);}
  catch(error){if(epoch===accountGeneration.current)reportError(error,"save");return;}
  finally{if(epoch===accountGeneration.current)favoriteStages.current.delete(stage);}
  if(epoch!==accountGeneration.current)return;
  notify(intent.liked?"Added to liked songs.":"Removed from liked songs.");warmResourceArtwork(t);
  try{await sendFavoriteIntent(owner.id,id,intent);}catch(error){if(epoch===accountGeneration.current)reportSyncError(error,()=>void syncFavorites(owner.id));}
 }

 async function updateSettings(patch:Partial<UserSettings>,guard?:ArtistChoiceEditGuard){
  if(!account)return;const accountId=account.id,epoch=accountGeneration.current;if(activeAccountId.current!==accountId)return;
  if(guard&&guard.artistChoiceVersion!==artistChoiceKey())throw new UserFacingError({kind:"validation",title:"Your artist choices changed.",message:"The current choices are shown. Check them before saving.",action:"Save current choices"},409);
  const clean=settingsFields(patch);if(!Object.keys(clean).length)return;if(clean.privateSession!==undefined||clean.learnFromListening!==undefined){flushListen(false,true);audible.current={eventId:cryptoId(),sequence:0,ms:0,totalMs:0,terminal:false,last:performance.now(),media:audio.current?.currentTime||0,context:audible.current.context,contextId:audible.current.contextId};}
  for(const key of Object.keys(clean)){if(!(key in pendingPreferences.current)&&key in serverPreferences.current){preferenceBase.current={...preferenceBase.current,[key]:serverPreferences.current[key as keyof UserSettings]};preferenceBaseRevisions.current={...preferenceBaseRevisions.current,[key]:serverPreferenceFieldRevisions.current[key]||0};}}
  pendingPreferences.current={...pendingPreferences.current,...clean};pendingPreferenceOperations.current=mergePreferenceIntents(pendingPreferenceOperations.current,createPreferenceIntents(accountId,clean,preferenceSyncMetadata()));settingsVersion.current++;
  const updated={...runtime.current.settings,...clean};applySettings(updated);
  if(clean.audioTechnology!==undefined)void applyAudioTechnology(audioTechnology(clean.audioTechnology)).catch(error=>notify(error instanceof Error?error.message:"This sound could not be enabled."));
  const saved=writePreferenceDraft(accountId,updated,true,pendingPreferences.current,preferenceSyncMetadata());void saved.catch(()=>{});
  const debounce=new Promise<void>(resolve=>setTimeout(resolve,180));
  const operation=settingsQueue.current.catch(()=>{}).then(async()=>{
   await saved;await debounce;if(epoch!==accountGeneration.current||runtime.current.account?.id!==accountId||navigator.onLine===false)return;
   await sendPreferenceChanges(accountId);
  });settingsQueue.current=operation.catch(()=>{});
  void operation.catch(error=>{if(epoch===accountGeneration.current)reportSyncError(error,()=>void syncSettings(accountId));});
  // Completing a settings action waits only for its local journal. Account
  // reconciliation cannot hold settings controls or a completed save open.
  await saved;
 }
 function prepareOfflineCompanions(accountId:string,t:MusicTrack){
  warmResourceArtwork(t);if(activeAccountId.current!==accountId)return;
  const id=effectiveId(t),key=accountId+":"+id;if(companionQueue.current.has(key)||companionJobs.current.has(key))return;
  companionQueue.current.set(key,{owner:accountId,track:{...t,id}});drainOfflineCompanions();
 }
 function drainOfflineCompanions(){
  // A large saved library can need its companions backfilled. Two background
  // requests at a time leave room for visible pages and audio transfers.
  if(navigator.onLine===false)return;
  while(companionJobs.current.size<2&&companionQueue.current.size){
   const [key,{owner,track}]=companionQueue.current.entries().next().value!;companionQueue.current.delete(key);if(activeAccountId.current!==owner)continue;
   const epoch=accountGeneration.current,controller=new AbortController();companionJobs.current.set(key,controller);accountRequests.current.add(controller);warmResourceArtwork(track);
   void prefetchPreferredReadings(track,runtime.current.settings,controller.signal,owner).catch(()=>{}).finally(()=>{accountRequests.current.delete(controller);if(companionJobs.current.get(key)===controller)companionJobs.current.delete(key);if(epoch===accountGeneration.current)drainOfflineCompanions();});
  }
 }
 function managerFor(accountId:string){
  const previous=downloadManager.current;if(previous?.accountId===accountId)return previous;
  previous?.manager.dispose();const epoch=accountGeneration.current;
  const companions=new Set<string>();
  const manager=new DurableDownloadManager({accountId,resolve:(t,signal,options)=>resolve(t,signal,options),onChange:entries=>{if(epoch===accountGeneration.current&&activeAccountId.current===accountId){downloadSnapshot.current=entries;downloadStore.publish(entries);const membership=downloadStore.getMembershipSnapshot();setDownloads(previous=>previous===membership?previous:membership);for(const entry of Object.values(entries))if(entry.status==="ready"&&entry.requested!==false&&!companions.has(entry.track.id)){companions.add(entry.track.id);prepareOfflineCompanions(accountId,entry.track);}}},onError:(error)=>{if(epoch===accountGeneration.current&&activeAccountId.current===accountId)reportError(error,"download");}});
  const hydrated=manager.hydrate();void hydrated.catch(()=>{});const value={accountId,manager,hydrated};downloadManager.current=value;
  manager.setPriorities(upcomingQueue(runtime.current.queue,runtime.current.currentEntryId).map(entry=>effectiveId(entry.track)),runtime.current.track?effectiveId(runtime.current.track):undefined);
  return value;
 }
 function requestDownload(t:MusicTrack){const owner=activeAccountId.current;if(!owner)return;const id=effectiveId(t),key=owner+":"+id;if(removeJobs.current.has(key)||requestedDownloads.current.has(key))return;const current=downloadSnapshot.current[id];if(current?.status==="ready"&&current.requested!==false){notify("This recording is already saved on your device.");return;}if(current?.requested!==false&&current&&["queued","resolving","downloading"].includes(current.status))return;const managed=managerFor(owner),epoch=accountGeneration.current;
  prepareOfflineCompanions(owner,t);void navigator.storage?.persist?.().catch(()=>{});const task=managed.hydrated.then(()=>{if(epoch!==accountGeneration.current||requestedDownloads.current.get(key)!==task)return;return managed.manager.enqueue({...t,id},{mode:"full",requested:true,priority:100});}).then(()=>{if(epoch===accountGeneration.current&&requestedDownloads.current.get(key)===task&&downloadSnapshot.current[effectiveId(t)]?.status==="ready")notify("Saved on this device. Ready for the offline hours.");}).catch(error=>{if(epoch===accountGeneration.current&&error?.name!=="AbortError")reportError(error,"download",()=>requestDownload(t));}).finally(()=>{if(requestedDownloads.current.get(key)===task)requestedDownloads.current.delete(key);});requestedDownloads.current.set(key,task);
 }
 function pauseDownload(id:string){const managed=downloadManager.current;if(managed)void managed.manager.pause(id).catch(error=>reportError(error,"download"));}
 function resumeDownload(id:string){const managed=downloadManager.current;if(managed)void managed.manager.resume(id).catch(error=>{if(error?.name!=="AbortError")reportError(error,"download",()=>resumeDownload(id));});}
 function cancelDownload(id:string){const owner=activeAccountId.current;if(owner)requestedDownloads.current.delete(owner+":"+id);const managed=downloadManager.current;if(managed)void managed.manager.cancel(id).catch(error=>reportError(error,"download"));}
 async function removeDownload(id:string){const owner=activeAccountId.current;if(!owner)return false;const epoch=accountGeneration.current,key=owner+":"+id;const pending=removeJobs.current.get(key);if(pending)return pending;requestedDownloads.current.delete(key);const operation=(async()=>{audioRemovalVersion.current.set(id,(audioRemovalVersion.current.get(id)||0)+1);for(const [entryId,value]of preparedQueueAudio.current)if(effectiveId(value.track)===id){releaseQueueAudio(value);preparedQueueAudio.current.delete(entryId);}const managed=managerFor(owner);await managed.hydrated;await managed.manager.remove(id);if(epoch===accountGeneration.current)notify("Download removed from this device.");return true;})();removeJobs.current.set(key,operation);try{return await operation;}catch(error){if(epoch===accountGeneration.current)reportError(error,"download",()=>void removeDownload(id));return false;}finally{removeJobs.current.delete(key);}}
 function addQueue(t:MusicTrack){if(upcomingQueue(runtime.current.queue,runtime.current.currentEntryId).some(e=>e.priority==="manual"&&effectiveId(e.track)===effectiveId(t))){notify("This song is already in your picks.");return;}updateQueue(appendManual(runtime.current.queue,runtime.current.currentEntryId,{entryId:cryptoId(),track:t,priority:"manual",context:"manual-queue"}));notify("Added to your picks, ahead of the automatic queue.");}
 function removeQueue(id:string){const r=runtime.current;const index=r.queue.findIndex(entry=>entry.entryId===id);if(index<0)return;const next=r.queue.filter(entry=>entry.entryId!==id);updateQueue(next);if(id===r.currentEntryId){if(next[index])void startEntry(next[index]);else{clearPlaybackSelection();saveListening();}}notify("Removed from your queue.");}
 function moveQueue(id:string,delta:number){const next=moveUpcoming(runtime.current.queue,runtime.current.currentEntryId,id,delta);if(next!==runtime.current.queue){updateQueue(next);notify("Your listening order has changed.");}}
 function reorderQueue(id:string,beforeId:string|null){const next=reorderUpcoming(runtime.current.queue,runtime.current.currentEntryId,id,beforeId);if(next!==runtime.current.queue){updateQueue(next);notify("Your listening order has changed.");}}
 function clearQueue(){updateQueue(clearUpcoming(runtime.current.queue,runtime.current.currentEntryId));notify("Upcoming songs cleared. Your current song keeps playing.");}
 function finishSleep(){if(sleepTimer.current)clearTimeout(sleepTimer.current);sleepTimer.current=null;sleepUntil.current=null;setSleepMinutes(null);pause(false);saveListening(false);notify("A quiet end to your listening.");}
 function expireSleep(){if(sleepUntil.current===null||Date.now()<sleepUntil.current)return false;finishSleep();return true;}
 function armSleep(until:number|null){if(sleepTimer.current)clearTimeout(sleepTimer.current);sleepUntil.current=until;setSleepMinutes(until?Math.max(0,Math.ceil((until-Date.now())/60000)):null);if(until)sleepTimer.current=setTimeout(()=>{if(sleepUntil.current!==until)return;if(!expireSleep())armSleep(until);},Math.max(0,until-Date.now()));}
 function setSleepTimer(minutes:number|null){if(minutes!==null&&(!Number.isFinite(minutes)||minutes<1||minutes>180))return;armSleep(minutes===null?null:Date.now()+minutes*60000);saveListening();if(minutes!==null)void updateSettings({sleepTimerMinutes:Math.round(minutes)}).catch(error=>reportError(error,"save"));}
 async function logout(){if(logoutJob.current)return logoutJob.current;if(!account)return;const operation=(async()=>{
  pause(false);let timeout:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([Promise.allSettled([listeningSync.current?.flush(true),drainListen(account.id,{timeoutMs:5000,maxDurationMs:5000,maxChunks:20})]),new Promise<void>(resolve=>{timeout=setTimeout(resolve,5000);})]);}finally{if(timeout)clearTimeout(timeout);}
  await signOut({redirect:false});
  const session=await requestJson<{user?:unknown}|null>("/api/auth/session",{cache:"no-store"},{context:"account",acceptNull:true});
  if(session?.user)throw new UserFacingError(responseIssue(503,null,"account"));
  await forgetActiveAccount().catch(()=>{});clearResources(account.id);switchAccount(null);setAccount(null);runtime.current.account=null;location.href="/login";
 })();logoutJob.current=operation;try{await operation;}finally{logoutJob.current=null;}}
 useEffect(()=>{if(!account)return;const id=account.id,epoch=accountGeneration.current;const sync=new ListeningSync(id,deviceIdentity(),state=>{if(epoch===accountGeneration.current)restoreListening(state);},()=>{if(epoch===accountGeneration.current)reportError(new UserFacingError({kind:"storage",title:"Your listening session could not be saved.",message:"Allow browser storage to keep your queue and playback position on this device.",action:"Check again"}),"save");},signal=>accountJson("/api/v2/listening-session",{signal},"page",id),()=>invalidateAccountRead("/api/v2/listening-session"));listeningSync.current=sync;void sync.start();
  let stopped=false,draining=false,refreshing=false,nextDrain:ReturnType<typeof setTimeout>|undefined;
  async function syncHistory(){
   if(stopped||draining||epoch!==accountGeneration.current)return;
   clearTimeout(nextDrain);draining=true;
   try{
    const result=await drainListen(id);
    if(stopped||epoch!==accountGeneration.current)return;
    if(result?.accepted){
     for(const path of ["/api/v2/history","/api/v2/profile","/api/v2/bloom/shelf"])invalidateResources(id,path);
     accountReadCoordinator(id).invalidate("/api/v2/taste");
    }
    if(result?.more)nextDrain=setTimeout(()=>void syncHistory(),50);
    else if(result?.accepted)void syncTasteEvidence(id).catch(()=>{});
   }catch{/* The journal remains available for the next reconnect or poll. */}
   finally{draining=false;}
  }
  async function refresh(periodic=false){if(refreshing||document.visibilityState==="hidden"||navigator.onLine===false||epoch!==accountGeneration.current)return;if(periodic&&!accountReadCoordinator(id).advancePeriodicBoundary())return;refreshing=true;try{await Promise.allSettled([sync.refresh(),syncSettings(id),syncFavorites(id)]);if(epoch===accountGeneration.current)await syncTasteEvidence(id).catch(()=>{});}finally{refreshing=false;}}
  const interval=setInterval(()=>{void refresh(true);void syncHistory();},15000);const focus=()=>{void refresh();void syncHistory();};const hidden=()=>{if(document.visibilityState==="hidden"){flushListen();if(runtime.current.status==="playing")saveListening(false);void sync.flush(true).catch(()=>{});}else focus();};const hide=()=>{flushListen();if(runtime.current.status==="playing")saveListening(false);void sync.flush(true).catch(()=>{});};window.addEventListener("focus",focus);window.addEventListener("pagehide",hide);document.addEventListener("visibilitychange",hidden);window.addEventListener("online",focus);void syncHistory();
  return()=>{stopped=true;clearTimeout(nextDrain);clearInterval(interval);window.removeEventListener("focus",focus);window.removeEventListener("pagehide",hide);document.removeEventListener("visibilitychange",hidden);window.removeEventListener("online",focus);sync.stop();if(listeningSync.current===sync)listeningSync.current=null;};
 // Account generation guards isolate restored state and callbacks.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[account?.id]);
 useEffect(()=>()=>{if(sleepTimer.current)clearTimeout(sleepTimer.current);if(toastTimer.current)clearTimeout(toastTimer.current);},[]);

 mediaActions.current={play:resumePlayback,pause:()=>pause(),nexttrack:next,previoustrack:previous,seekto:details=>{if(typeof details.seekTime==="number")seek(details.seekTime*1000);}};
 useEffect(()=>{
  const session=navigator.mediaSession;
  if(!session)return;
  setSystemMediaActions(dispatchSystemMediaAction.current);
  return()=>{setSystemMediaActions(null);session.metadata=null;setSystemPlaybackState("none");};
 },[]);
 useEffect(()=>{
  const session=navigator.mediaSession;
  if(!session)return;
  if(typeof MediaMetadata!=="undefined")session.metadata=track?new MediaMetadata({title:track.title,artist:track.artists.join(", "),album:track.albumTitle||"",artwork:track.coverUrl?[{src:track.coverUrl,sizes:"512x512",type:"image/jpeg"}]:[]}):null;
 },[track]);
 useEffect(()=>{
  // Keep the last transport state through buffering and queue handoffs.
  if(status==="idle"||status==="error")setSystemPlaybackState("none");
  else if(status==="playing"||status==="paused")setSystemPlaybackState(status);
 },[status]);
 const value:MusicState={account,booting,offline,settings,artistChoiceVersion,updateSettings,track,status,error,get positionMs(){return progressStore.getSnapshot().positionMs;},get durationMs(){return progressStore.getSnapshot().durationMs;},playbackProgress:progressStore,queue,currentEntryId,preparingTrack,getPlaybackChoiceVersion:()=>playbackChoiceVersion.current,getPlaybackPosition:playbackPosition,play,playQueueEntry,togglePlay,pause:()=>pause(),next,previous,seek,addQueue,removeQueue,moveQueue,reorderQueue,clearQueue,smartQueue,smartQueueBusy,parkedPicks,restoreParkedPicks,shuffle,setShuffle,repeat,setRepeat,volume,setVolume,liked,toggleLike,downloads,requestDownload,cancelDownload,pauseDownload,resumeDownload,removeDownload,effectiveId,ensureRecording,preparePlaybackAudio,modal,shareTrack,openModal:(modal,subject)=>{setShareTrack(subject||null);setModal(modal);},closeModal:()=>setModal(null),notify,toast,notice,reportError,dismissNotice:()=>setNotice(null),retryConnection:()=>setConnectionVersion(v=>v+1),logout,sleepMinutes,setSleepTimer};
 liveActions.current=value;
 if(!stableActions.current){stableActions.current=Object.fromEntries(Object.keys(musicActions(value)).map(key=>[key,(...args:unknown[])=>{
  const action=liveActions.current?.[key as keyof MusicState];
  if(typeof action!=="function")throw new Error("The music action is unavailable.");
  return Reflect.apply(action,undefined,args);
 }])) as MusicActions;}
 const view=musicView(value,aliasesRevision),previousView=stableView.current;
 if(!previousView||Object.keys(view).some(key=>!Object.is(view[key as keyof MusicView],previousView[key as keyof MusicView])))stableView.current=view;
 return <Context.Provider value={value}><ProgressContext.Provider value={progressStore}><MusicViewProvider view={stableView.current!} actions={stableActions.current} downloads={downloadStore}>{children}</MusicViewProvider></ProgressContext.Provider></Context.Provider>;
}
function cryptoId(){return typeof crypto!=="undefined"&&typeof crypto.randomUUID==="function"?crypto.randomUUID():"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2).padEnd(12,"0").slice(0,12);}
