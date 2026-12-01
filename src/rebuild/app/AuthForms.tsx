"use client";
import { useRef, useState } from "react";
import { requestJson, UserFacingError, responseIssue } from "./errors";
import { RecoveryNotice } from "./RecoveryNotice";
import { signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Blossom, Branch } from "./Brand";
import { Icon } from "./Icon";
import {useScreenActions} from "./screenActions";
import s from "./ink.module.css";
export function AuthForms({register=false}:{register?:boolean}){
 const query=useSearchParams();const form=useRef<HTMLFormElement>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState<unknown>(null);const actions=useScreenActions(null,register?"register":"login");const registered=useRef<{username:string;email:string}|null>(null);
 const [passwordVisible,setPasswordVisible]=useState(false);
 async function submit(event:React.FormEvent<HTMLFormElement>){
  event.preventDefault();
  const controller=actions.begin("submit");
  if(!controller)return;
  setBusy(true);setError(null);
  const data=new FormData(event.currentTarget);
  const username=String(data.get("username")||"").trim();
  const email=String(data.get("email")||"").trim();
  const password=String(data.get("password")||"");
  let navigating=false;
  try{
   if(register&&(registered.current?.username!==username||registered.current?.email!==email)){
    await requestJson("/api/auth/register",{method:"POST",signal:controller.signal,headers:{"Content-Type":"application/json"},body:JSON.stringify({username,email,password})},{context:"account"});
    if(!actions.current("submit",controller))return;
    registered.current={username,email};
   }
   if(!actions.current("submit",controller))return;
   const fallback=new URL(register?"/onboarding":"/home",window.location.origin);
   const next=register?null:query.get("next");
   let target=fallback;
   if(next?.startsWith("/")&&!next.startsWith("//")&&!next.includes("\\")){
    try{
     const requested=new URL(next,fallback);
     if(requested.origin===fallback.origin)target=requested;
    }catch{/* Keep the default destination for a malformed return URL. */}
   }
   const result=await signIn("credentials",{
    identifier:register?username:String(data.get("identifier")||"").trim(),
    password,redirect:false,redirectTo:target.href,
   });
   if(!actions.current("submit",controller))return;
   if(!result?.ok||result.error)throw new UserFacingError(result?.error==="CredentialsSignin"?responseIssue(400,{error:"Invalid credentials"},"account"):responseIssue(503,null,"account"));
   // Start the signed-in page with the new cookie and a fresh router state.
   window.location.replace(target.href);
   navigating=true;
  }catch(e){if(actions.current("submit",controller))setError(e);}
  finally{if(actions.finish("submit",controller)&&!navigating)setBusy(false);}
 }
 return <div className={s.authRoot}>
  <div className={s.authArtwork}>
   <Link href="/" className={s.brand}><Blossom/><span>sakura<small>your little music world</small></span></Link>
   <Branch className={s.authBranch}/>
   <div><span className={s.eyebrow}>音楽と、ひと息。</span><h2>Music, with<br/><em>room to breathe.</em></h2><p>A quiet place to listen to the music you love.</p></div>
  </div>
  <form ref={form} className={s.authForm} onSubmit={submit}>
   <span className={s.eyebrow}>{register?"CREATE YOUR ACCOUNT":"WELCOME BACK"}</span>
   <h1>{register?<>Make yourself<br/>at home.</>:<>It’s good to<br/>have you back.</>}</h1>
   <p>{register?"Keep your songs, playlists, and listening preferences together.":"Your library and listening preferences are here."}</p>
   {register?<>
    <label>Your username<input disabled={busy} name="username" autoComplete="username" pattern="[a-zA-Z0-9_]{3,30}" minLength={3} maxLength={30} placeholder="Choose a username" required/></label>
    <label>Email<input disabled={busy} name="email" type="email" autoComplete="email" maxLength={254} placeholder="you@example.com" required/></label>
   </>:<label>Username or email<input disabled={busy} name="identifier" autoComplete="username" maxLength={254} required/></label>}
   <div className={s.authPasswordField}>
    <label htmlFor="auth-password">Password</label>
    <div className={s.authPasswordControl}>
     <input id="auth-password" disabled={busy} name="password" type={passwordVisible?"text":"password"} autoComplete={register?"new-password":"current-password"} minLength={register?10:1} maxLength={256} placeholder={register?"At least 10 characters":""} required/>
     <button className={`${s.iconButton} ${s.authPasswordToggle}`} type="button" disabled={busy} aria-label={passwordVisible?"Hide password":"Show password"} aria-controls="auth-password" onClick={()=>setPasswordVisible(visible=>!visible)}>
      <Icon name={passwordVisible?"eyeOff":"eye"} size={18}/>
     </button>
    </div>
   </div>
   {Boolean(error)&&<RecoveryNotice error={error} context="account" retry={()=>form.current?.requestSubmit()}/>}
   <button className={s.primaryButton} type="submit" disabled={busy}>{busy?(register?"Creating your account…":"Signing in…"):register?"Create your account":"Sign in"}</button>
   <p>{register?"Already have an account?":"New to Sakura?"} <Link href={register?"/login":"/register"}>{register?"Sign in":"Create an account"}</Link></p>
   <small>Your listening history and downloads stay private to your account.</small>
  </form>
 </div>;
}
