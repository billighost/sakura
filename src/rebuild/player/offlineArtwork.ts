import { approvedArtworkUrl } from "./imagePolicy";
import { responsiveArtworkSources, sameOriginArtworkUrl } from "./imageUrl";

const ARTWORK_FIELDS = /^(?:coverUrls?|imageUrls?|artistImageUrl|picture(?:_(?:small|medium|big|xl))?|artworkUrl)$/;
const MAX_ARTWORK_PATHS = 4096;
const pending = new Set<string>();
let scheduled = false;

/** Warm the images in saved data, including cards below the lazy-load viewport. */
export function resourceArtworkPaths(value: unknown): string[] {
  const paths = new Set<string>(), seen = new Set<object>();
  let visited = 0;
  const add = (raw: unknown) => {
    if (Array.isArray(raw)) { raw.forEach(add); return; }
    if (typeof raw !== "string" || !raw || raw.length > 3000 || paths.size >= MAX_ARTWORK_PATHS) return;
    if (/^\/(?:bloom\/covers\/|og\/)/.test(raw)) { paths.add(raw); return; }
    try {
      approvedArtworkUrl(raw);
      const sources = responsiveArtworkSources(raw, true);
      const variants = sources.srcSet?.split(", ").map(source => { const [url, width] = source.split(" "); return {url, width: Number(width.slice(0, -1))}; });
      // One useful sleeve serves small rows and larger cards from the same cache.
      paths.add(variants?.find(source => source.width >= 640)?.url || variants?.at(-1)?.url || sameOriginArtworkUrl(raw)!);
    } catch { /* Only public, approved artwork belongs in shared device storage. */ }
  };
  const walk = (entry: unknown) => {
    if (!entry || typeof entry !== "object" || seen.has(entry) || visited++ >= 24000 || paths.size >= MAX_ARTWORK_PATHS) return;
    seen.add(entry);
    if (Array.isArray(entry)) { entry.forEach(walk); return; }
    for (const [key, item] of Object.entries(entry)) { if (ARTWORK_FIELDS.test(key)) add(item); else if (typeof item === "object") walk(item); }
  };
  walk(value);
  return [...paths];
}

export function warmResourceArtwork(value: unknown): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || navigator.onLine === false) return;
  for (const path of resourceArtworkPaths(value)) pending.add(path);
  if (!pending.size || scheduled) return;
  scheduled = true;
  // The initial visit can produce its cards before the first worker claims it.
  void navigator.serviceWorker.ready.then(registration => {
    const worker = navigator.serviceWorker.controller || registration.active;
    if (worker && navigator.onLine !== false) {
      const paths = [...pending];
      for (let start = 0; start < paths.length; start += 256) worker.postMessage({type: "sakura-cache-artwork", paths: paths.slice(start, start + 256)});
    }
    pending.clear();
  }).catch(() => { pending.clear(); }).finally(() => { scheduled = false; });
}
