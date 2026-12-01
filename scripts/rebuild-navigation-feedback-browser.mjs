import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {chromium,expect} from "@playwright/test";
import {encode} from "next-auth/jwt";
import "dotenv/config";

// All account APIs are intercepted; this proof only runs against a local app.
const target=new URL(process.env.SAKURA_TEST_URL||"http://127.0.0.1:3012");
assert.ok(["http:","https:"].includes(target.protocol)&&["localhost","127.0.0.1","[::1]"].includes(target.hostname)&&target.pathname==="/"&&!target.username&&!target.password&&!target.search&&!target.hash,"Use a loopback Next server origin");
const base=target.origin,secret=process.env.AUTH_SECRET||process.env.NEXTAUTH_SECRET;
assert.ok(secret,"Local authentication signing configuration is required");
const account={id:"97090000-0000-4000-8000-000000000491",username:"Navigation feedback",email:"navigation-feedback@example.invalid"};
const settings={theme:"light",audioTechnology:"none",audioQuality:"data-saver",privateSession:false,reducedMotion:true,openingAnimation:0,onboarded:true,discovery:.4,volume:.2,shuffle:false,repeat:"off",seedArtists:[],seedGenres:[]};
const track={recordingId:"97090000-0000-4000-8000-000000000492",metadata:{title:"Instant navigation fixture",artists:["Navigation ensemble"],durationMs:120000},reference:{provider:"deezer",id:"navigation-feedback"},references:[{provider:"deezer",id:"navigation-feedback"}],coverUrl:null};
const token=await encode({token:{id:account.id,name:account.username},secret,salt:"authjs.session-token"});
const browser=await chromium.launch({channel:"chrome",headless:true}),context=await browser.newContext({serviceWorkers:"block",reducedMotion:"reduce",viewport:{width:1280,height:900}});
const errors=[],checks=[];let releaseSearch,heldSearch=0;
const searchGate=new Promise(resolve=>{releaseSearch=resolve;});
try{
 await context.addCookies([{name:"authjs.session-token",value:token,url:base}]);
 await context.addInitScript(()=>{
  sessionStorage.setItem("sakura-ink-opening","1");
  window.navigationFeedback={click:null,visible:null};
  document.addEventListener("click",event=>{
   const button=event.target instanceof Element?event.target.closest("button"):null;
   if(button?.getAttribute("aria-label")==="Find music")window.navigationFeedback={click:performance.now(),visible:null};
  },true);
  new MutationObserver(()=>{const state=window.navigationFeedback;if(state.click!==null&&state.visible===null&&document.querySelector('[data-navigation-progress="/search"]'))state.visible=performance.now()-state.click;}).observe(document,{childList:true,subtree:true});
 });
 await context.route("**/*",async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  if(url.origin!==base)return route.abort();
  if(path==="/search"&&request.headers().rsc==="1"){heldSearch++;await searchGate;return route.continue();}
  if(!path.startsWith("/api/"))return route.continue();
  if(path==="/api/v2/bootstrap"||path==="/api/v2/profile")return route.fulfill({json:{profile:account,stats:{},topArtists:[],topSongs:[]}});
  if(path==="/api/v2/settings")return route.fulfill({json:settings});
  if(path==="/api/v2/listening-session")return route.fulfill({json:{session:null,serverTime:Date.now()}});
  if(path==="/api/v2/library/state")return route.fulfill({json:{favoriteStates:{}}});
  if(path==="/api/v2/library")return route.fulfill({json:{recordings:[],playlists:[]}});
  if(path==="/api/v2/feed"||path==="/api/v2/feed/hero"){
   const item={track,lane:"familiar",reason:"Prepared for this visit"};
   return route.fulfill({json:path.endsWith("hero")?{item,refreshAt:Date.now()+600000}:{items:[item],sections:[],nextCursor:null,personalized:true,totalCandidates:1,generatedAt:new Date().toISOString()}});
  }
  return route.fulfill({json:{accepted:true,artists:[],items:[],mixes:[],feedback:[],tasteEvidence:[],nextCursor:null}});
 });
 const page=await context.newPage();page.setDefaultTimeout(30000);page.on("pageerror",error=>errors.push(error.message));
 await page.goto(base+"/home",{waitUntil:"domcontentloaded",timeout:90000});
 await expect(page.locator('[data-personalized-feed="home"]')).toContainText(track.metadata.title);
 await page.getByRole("button",{name:"Find music",exact:true}).click();
 await expect(page.locator('[data-navigation-progress="/search"]')).toHaveText("Opening Search…",{timeout:1000});
 const feedbackMs=await page.evaluate(()=>window.navigationFeedback.visible);
 assert.ok(feedbackMs!==null&&feedbackMs<500,"Opening feedback must paint before the held server navigation completes");
 await expect.poll(()=>heldSearch).toBeGreaterThan(0);
 await expect(page.locator('[data-personalized-feed="home"]')).toContainText(track.metadata.title);
 checks.push("A page button paints opening feedback immediately while RSC is held, and the current page remains available.");
 await page.getByRole("navigation",{name:"Main navigation",exact:true}).getByRole("link",{name:"Home",exact:true}).click();
 await expect(page.locator("[data-navigation-progress]")).toHaveCount(0);
 checks.push("Selecting the visible Home page cancels pending opening feedback even though its pathname does not change.");
 await page.getByRole("button",{name:"Find music",exact:true}).click();
 await expect(page.locator('[data-navigation-progress="/search"]')).toBeVisible({timeout:1000});
 await page.getByRole("navigation",{name:"Main navigation",exact:true}).getByRole("link",{name:"Discover",exact:true}).click();
 await expect(page.locator('[data-personalized-feed="discover"]')).toContainText(track.metadata.title);
 await expect(page.locator("[data-navigation-progress]")).toHaveCount(0);
 releaseSearch();
 await page.waitForTimeout(500);
 assert.equal(new URL(page.url()).pathname,"/discover","A superseded response cannot reopen the earlier page");
 checks.push("A second route remains interactive, supersedes the opening indicator, and clears it when the page commits.");
 await page.getByRole("button",{name:"Find music",exact:true}).click();
 await expect(page.getByRole("heading",{name:"What’s on your mind?",exact:true})).toBeVisible({timeout:30000});
 await expect(page.locator("[data-navigation-progress]")).toHaveCount(0);
 checks.push("The released Search route opens normally and leaves no stale progress indicator.");
 assert.deepEqual(errors,[]);
 const report={scope:"Real local Next navigation with synthetic account APIs, stalled Search RSC, and reduced motion",feedbackMs,heldSearch,checks,errors};
 await fs.mkdir(".local/navigation-feedback",{recursive:true});await fs.writeFile(".local/navigation-feedback/report.json",JSON.stringify(report,null,2));
 console.log(JSON.stringify(report,null,2));
}catch(error){
 const page=context.pages()[0];await fs.mkdir(".local/navigation-feedback",{recursive:true});await page?.screenshot({path:".local/navigation-feedback/failure.png"}).catch(()=>{});
 console.error(JSON.stringify({heldSearch,errors,path:page?new URL(page.url()).pathname:null,feedback:await page?.evaluate(()=>window.navigationFeedback).catch(()=>null)}));throw error;
}finally{releaseSearch();await context.close();await browser.close();}
