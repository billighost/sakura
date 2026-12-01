"use client";
import {useEffect,useState} from "react";
import {Artwork} from "@/rebuild/app/Elements";
import {useResource} from "@/rebuild/app/resources";
import {BloomCover} from "@/rebuild/bloom/BloomCover";
type Data={recordings:{id:string;title:string;coverUrl:string}[];artists:{id:string;name:string;imageUrl:string}[]};
export default function OfflineArtworkRoom(){
 const [dark,setDark]=useState(false),resource=useResource<Data>("97090000-0000-4000-8000-000000000701","/api/v2/offline-artwork-check");
 useEffect(()=>{void navigator.serviceWorker.register("/sw.js",{scope:"/"});},[]);
 return <main id="music-main" style={{padding:24}}><h1>Offline artwork components</h1><output data-artwork-resource>{resource.data?"saved":resource.error?.message||"loading"}</output><button id="theme" onClick={()=>setDark(value=>!value)}>Change illustration theme</button><section id="first-cover" style={{width:320}}><Artwork url={resource.data?.recordings[0]?.coverUrl} title="First album"/></section><section id="artist-photo" style={{width:320}}><Artwork url={resource.data?.artists[0]?.imageUrl} title="Artist portrait"/></section><section id="bloom-cover" style={{width:320}}><BloomCover design="sakura" theme={dark?"dark":"light"}/></section><section id="unseen-cover" style={{width:320,marginTop:3000}}><Artwork url={resource.data?.recordings[1]?.coverUrl} title="Unseen album"/></section></main>;
}
