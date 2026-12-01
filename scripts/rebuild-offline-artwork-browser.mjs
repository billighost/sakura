/** Native responsive images, actual service-worker storage and a cold offline restart. */
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile, mkdir, writeFile} from "node:fs/promises";
import {chromium, expect} from "@playwright/test";
import sharp from "sharp";

const worker = await readFile(new URL("../public/sw.js", import.meta.url));
const pixel = await sharp({create: {width: 640, height: 640, channels: 4, background: "#c7d6bb"}}).png().toBuffer();
const raw = "https://cdn-images.dzcdn.net/images/cover/5718f7c81c27e0b2417e2a4c45224f8a/1000x1000-000000-80-0-0.jpg";
const imagePath = width => "/api/v2/image?url=" + encodeURIComponent(raw.replace("1000x1000", width + "x" + width));
const html = '<!doctype html><html><body><main id="music-main"><img id="cover" width="320" height="320" alt="Saved album" src="' + imagePath(192) + '" srcset="' + imagePath(192) + ' 192w, ' + imagePath(1000) + ' 1000w" sizes="320px"></main><script>navigator.serviceWorker.register("/sw.js");</script></body></html>';
const requests = [];
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/sw.js") { response.writeHead(200, {"Content-Type": "text/javascript", "Cache-Control": "no-store"}); response.end(worker); return; }
  if (url.pathname === "/api/v2/image") { requests.push(url.searchParams.get("url")); response.writeHead(200, {"Content-Type": "image/png", "Cache-Control": "no-store"}); response.end(pixel); return; }
  if (url.pathname.startsWith("/bloom/covers/")) { requests.push(url.pathname + url.search); response.writeHead(200, {"Content-Type": "image/png", "Cache-Control": "no-store"}); response.end(pixel); return; }
  if (["/home", "/offline"].includes(url.pathname)) { response.writeHead(200, {"Content-Type": "text/html"}); response.end(html); return; }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({headless: true});
const context = await browser.newContext({serviceWorkers: "allow", viewport: {width: 390, height: 844}});
const page = await context.newPage(), errors = [], checks = [];
page.on("pageerror", error => errors.push(error.message));
try {
  await page.goto(base + "/home", {waitUntil: "domcontentloaded"});
  await page.evaluate(async () => { await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, {once: true})); });
  await page.evaluate(paths => {
    navigator.serviceWorker.controller.postMessage({type: "sakura-cache-artwork", paths});
    navigator.serviceWorker.controller.postMessage({type: "sakura-cache-route", path: "/home", assets: [], assetsComplete: true});
  }, [imagePath(640), "/bloom/covers/sakura-light-960.webp?v=fixture", "/bloom/covers/sakura-dark-960.webp?v=fixture"]);
  await expect.poll(() => page.evaluate(async paths => {
    const cache = await caches.open("sakura-ink-artwork-v1");
    return (await Promise.all(paths.map(path => cache.match(path)))).every(Boolean) && Boolean(await (await caches.open("sakura-ink-shell-v4")).match("/home"));
  }, [imagePath(640), "/bloom/covers/sakura-light-960.webp?v=fixture", "/bloom/covers/sakura-dark-960.webp?v=fixture"])).toBe(true);
  const count = requests.length;
  await page.evaluate(path => { const image = new Image(); image.id = "small-cover"; image.src = path; document.body.append(image); }, imagePath(96));
  await expect.poll(() => page.locator("#small-cover").evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  assert.equal(requests.length, count); checks.push("A native small thumbnail reuses a saved larger sleeve without another transfer.");

  await context.setOffline(true);
  const cdp = await context.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await context.setOffline(true);
  await page.reload({waitUntil: "domcontentloaded"});
  await expect.poll(() => page.locator("#cover").evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  assert.equal(requests.length, count); checks.push("Cold offline reload decodes a responsive album cover after restarting the worker.");
  await page.evaluate(() => { const image = new Image(); image.id = "dark-cover"; image.src = "/bloom/covers/sakura-dark-480.webp?v=fixture"; document.body.append(image); });
  await expect.poll(() => page.locator("#dark-cover").evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  assert.equal(requests.length, count); checks.push("The dark illustrated cover reuses saved pixels at a different responsive size while offline.");
  assert.deepEqual(errors, []);
  await mkdir(".local", {recursive: true});
  await writeFile(".local/audit-offline-artwork-browser.json", JSON.stringify({status: "passed", checks, imageTransfers: requests.length, pageErrors: errors}, null, 2) + "\n");
  console.log(JSON.stringify({status: "passed", checks, imageTransfers: requests.length}));
} catch (error) {
  console.log(JSON.stringify({error: error.message, requests, page: await page.evaluate(async () => ({online: navigator.onLine, controller: navigator.serviceWorker.controller?.scriptURL, image: {src: document.getElementById("cover")?.currentSrc, width: document.getElementById("cover")?.naturalWidth}, caches: await Promise.all((await caches.keys()).map(async name => ({name, keys: (await (await caches.open(name)).keys()).map(request => request.url)})))})).catch(() => null), errors}));
  throw error;
} finally {
  await context.close(); await browser.close(); await new Promise(resolve => server.close(resolve));
}
