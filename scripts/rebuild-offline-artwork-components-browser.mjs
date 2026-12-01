/** Real Elements.Artwork/useResource/BloomCover components with a synthetic local gateway. */
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {connect} from "node:net";
import {mkdir,copyFile,stat,rm,rmdir,readFile,writeFile} from "node:fs/promises";
import {chromium,expect as baseExpect} from "@playwright/test";
import sharp from "sharp";
import {encode} from "next-auth/jwt";
import "dotenv/config";

const expect=baseExpect.configure({timeout:30000}),upstream=new URL(process.env.SAKURA_TEST_URL||"http://127.0.0.1:3012");
assert.ok(["127.0.0.1","localhost","[::1]"].includes(upstream.hostname));
const directory="src/app/offline-artwork-check",routeFile=directory+"/page.tsx";
assert.equal(await stat(routeFile).then(()=>true,()=>false),false,"Do not overwrite an existing route.");
await mkdir(directory,{recursive:true});await copyFile("scripts/fixtures/offline-artwork-room.tsx",routeFile);
const original="https://cdn-images.dzcdn.net/images/cover/5718f7c81c27e0b2417e2a4c45224f8a/1000x1000-000000-80-0-0.jpg";
const unseen=original.replace("5718f7c81c27e0b2417e2a4c45224f8a","b".repeat(32)),portrait=original.replace("/cover/","/artist/");
const imagePath=raw=>"/api/v2/image?url="+encodeURIComponent(raw),warmPath=raw=>imagePath(raw.replace("1000x1000","640x640"));
const data={recordings:[{id:"97090000-0000-4000-8000-000000000702",title:"First album",coverUrl:original},{id:"97090000-0000-4000-8000-000000000703",title:"Unseen album",coverUrl:unseen}],artists:[{id:"artwork-artist-fixture",name:"Artist portrait",imageUrl:portrait}]};
const pixel=await sharp({create:{width:640,height:640,channels:4,background:"#c7d6bb"}}).png().toBuffer(),worker=await readFile("public/sw.js","utf8");
const counts={images:0,resources:0},requests=[],errors=[],checks=[],flights=new Set(),sockets=new Set(),failedRequests=[],consoleErrors=[];let base;
const server=createServer(async(request,response)=>{
 try{
  const url=new URL(request.url,base||upstream),path=url.pathname,method=request.method||"GET";
  if(path==="/sw.js"){response.writeHead(200,{"Content-Type":"text/javascript","Cache-Control":"no-store"});response.end(worker);return;}
  if(path==="/api/v2/image"){counts.images++;requests.push(url.searchParams.get("url"));response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"no-store"});response.end(pixel);return;}
  if(path==="/api/v2/offline-artwork-check"){counts.resources++;response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(data));return;}
  if(path.startsWith("/api/")){response.writeHead(405,{"Content-Type":"application/json"});response.end(JSON.stringify({error:"Only synthetic artwork APIs belong in this fixture."}));return;}
  assert.ok(["GET","HEAD"].includes(method),"Only read-only upstream requests are allowed.");
  const target=path==="/offline"?"/offline-artwork-check":path;
  const headers=new Headers();for(const[key,value]of Object.entries(request.headers))if(value!==undefined&&!["host","connection","content-length","accept-encoding"].includes(key))headers.set(key,Array.isArray(value)?value.join(", "):value);headers.set("accept-encoding","identity");
  const controller=new AbortController();flights.add(controller);response.on("close",()=>{if(!response.writableEnded)controller.abort();});
  try{
   const result=await fetch(new URL(target+url.search,upstream),{method,headers,redirect:"manual",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(90000)])}),forwarded={};
   result.headers.forEach((value,key)=>{if(!["content-length","content-encoding","transfer-encoding","connection","set-cookie"].includes(key))forwarded[key]=value;});
   response.writeHead(result.status,forwarded);response.end(method==="HEAD"?undefined:Buffer.from(await result.arrayBuffer()));
  }finally{flights.delete(controller);}
 }catch(error){if(!response.headersSent){response.writeHead(502,{"Content-Type":"text/plain"});response.end(error.message);}else response.destroy();}
});
server.on("upgrade",(request,socket,head)=>{
 const remote=connect(Number(upstream.port)||80,upstream.hostname,()=>{
  const headers=[];for(const[key,value]of Object.entries(request.headers))if(value!==undefined)headers.push(key+": "+(key==="host"?upstream.host:Array.isArray(value)?value.join(", "):value));
  remote.write(request.method+" "+request.url+" HTTP/"+request.httpVersion+"\r\n"+headers.join("\r\n")+"\r\n\r\n");if(head.length)remote.write(head);socket.pipe(remote).pipe(socket);
 });sockets.add(remote);sockets.add(socket);remote.on("error",()=>socket.destroy());socket.on("error",()=>remote.destroy());remote.on("close",()=>{sockets.delete(remote);socket.destroy();});socket.on("close",()=>{sockets.delete(socket);remote.destroy();});
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));base="http://127.0.0.1:"+server.address().port;
const browser=await chromium.launch({headless:true}),context=await browser.newContext({serviceWorkers:"allow",viewport:{width:390,height:844}}),page=await context.newPage();
const secret=process.env.AUTH_SECRET||process.env.NEXTAUTH_SECRET;assert.ok(secret,"Local synthetic auth signing requires the project authentication configuration.");
const token=await encode({token:{id:"97090000-0000-4000-8000-000000000701",name:"Offline artwork fixture"},secret,salt:"authjs.session-token"});await context.addCookies([{name:"authjs.session-token",value:token,url:base}]);
await context.addInitScript(()=>{sessionStorage.setItem("sakura-ink-opening","1");Object.defineProperty(navigator.serviceWorker,"getRegistrations",{value:async()=>[]});});
page.on("pageerror",error=>errors.push(error.message));
page.on("requestfailed",request=>failedRequests.push({path:new URL(request.url()).pathname,error:request.failure()?.errorText}));
page.on("console",message=>{if(message.type()==="error")consoleErrors.push(message.text());});
const loaded=selector=>expect.poll(()=>page.locator(selector+" img").evaluateAll(images=>images.length>0&&images.every(image=>image.complete&&image.naturalWidth>0))).toBe(true);
try{
 await page.goto(base+"/offline-artwork-check",{waitUntil:"domcontentloaded",timeout:90000});await expect(page.locator("[data-artwork-resource]")).toHaveText("saved");
 await page.evaluate(async()=>{await navigator.serviceWorker.ready;if(!navigator.serviceWorker.controller)await new Promise(resolve=>navigator.serviceWorker.addEventListener("controllerchange",resolve,{once:true}));});
 await loaded("#first-cover");await loaded("#artist-photo");
 await expect.poll(()=>page.evaluate(async paths=>{const cache=await caches.open("sakura-ink-artwork-v1");return (await Promise.all(paths.map(path=>cache.match(path)))).every(Boolean);},[warmPath(original),warmPath(portrait),warmPath(unseen)])).toBe(true);
 assert.ok(await page.locator("#unseen-cover").evaluate(element=>element.getBoundingClientRect().top)>2000);
 checks.push("Actual Elements.Artwork album covers and artist portraits use persistent image URLs; data warmup saves artwork below the viewport.");
 await expect.poll(()=>page.evaluate(async()=>{const cache=await caches.open("sakura-ink-artwork-v1"),keys=await cache.keys();return keys.some(request=>request.url.includes("/bloom/covers/sakura-dark-960.webp"));})).toBe(true);
 const before={...counts};await page.reload({waitUntil:"domcontentloaded"});await expect(page.locator("[data-artwork-resource]")).toHaveText("saved");await loaded("#first-cover");await loaded("#artist-photo");assert.deepEqual(counts,before);
 checks.push("An online reload reuses saved resource data and artwork without repeated image transfers.");
 await mkdir(".local/offline-artwork-components",{recursive:true});await page.screenshot({path:".local/offline-artwork-components/online.png"});
 // Next's development runtime needs HMR when booting. The standalone worker
 // browser test covers a cold offline restart; this fixture covers live components.
 await context.setOffline(true);await loaded("#first-cover");await loaded("#artist-photo");
 await page.locator("#unseen-cover").scrollIntoViewIfNeeded();await loaded("#unseen-cover");assert.deepEqual(counts,before);
 await page.locator("#theme").click();await expect(page.locator("#bloom-cover [data-theme]")).toHaveAttribute("data-theme","dark");await loaded("#bloom-cover");
 await page.setViewportSize({width:1440,height:960});await page.evaluate(()=>document.getElementById("first-cover").style.width="1000px");await page.locator("#first-cover").scrollIntoViewIfNeeded();await loaded("#first-cover");assert.deepEqual(counts,before);
 checks.push("Mounted offline components decode a previously unseen album, a larger responsive cover, and a dark Bloom theme switch from cached pictures.");
 assert.deepEqual(errors,[]);await page.screenshot({path:".local/offline-artwork-components/offline.png"});
 await writeFile(".local/offline-artwork-components/report.json",JSON.stringify({status:"passed",scope:"Actual repository React components and worker image caching through local synthetic API proxy; online reload and mounted offline interactions. Cold worker restart is covered by rebuild-offline-artwork-browser.mjs.",limitation:"Cold offline hydration of the Next development fixture did not complete while its dev runtime/HMR and route requests were unavailable. This component test therefore checks mounted offline interactions; the standalone browser test separately verifies a cold worker restart.",checks,counts,requests,pageErrors:errors},null,2)+"\n");
 console.log(JSON.stringify({status:"passed",checks,counts}));
}catch(error){console.log(JSON.stringify({error:error.message,counts,requests,pageErrors:errors,failedRequests,consoleErrors,page:await page.evaluate(()=>({title:document.title,html:document.querySelector("main")?.outerHTML.slice(0,2000),scripts:[...document.scripts].map(script=>script.src)})).catch(()=>null)}));throw error;}
finally{
 await context.close();await browser.close();for(const controller of flights)controller.abort();for(const socket of sockets)socket.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(routeFile,{force:true});await rmdir(directory).catch(()=>{});
}
