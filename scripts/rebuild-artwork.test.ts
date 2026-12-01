import assert from "node:assert/strict";
import { test } from "node:test";
import { responsiveArtworkSources, sameOriginArtworkUrl } from "../src/rebuild/player/imageUrl";
import { resourceArtworkPaths } from "../src/rebuild/player/offlineArtwork";

const cover = "https://cdn-images.dzcdn.net/images/cover/5718f7c81c27e0b2417e2a4c45224f8a/1000x1000-000000-80-0-0.jpg";

test("catalog thumbnails can select small native files while a large sleeve retains full resolution", () => {
  const sources = responsiveArtworkSources(cover);
  assert.ok(sources.src?.endsWith("/320x320-000000-80-0-0.jpg"));
  assert.ok(sources.srcSet?.includes("/96x96-000000-80-0-0.jpg 96w"));
  assert.ok(sources.srcSet?.includes("/192x192-000000-80-0-0.jpg 192w"));
  assert.ok(sources.srcSet?.includes(cover + " 1000w"));
  assert.equal(sameOriginArtworkUrl(cover), `/api/v2/image?url=${encodeURIComponent(cover)}`, "Share/export retains the original artwork");
});

test("small catalog originals are never upscaled and proxied variants keep the offline image endpoint", () => {
  const small = cover.replace("1000x1000", "250x250");
  const sources = responsiveArtworkSources(small, true);
  assert.equal(sources.src, sameOriginArtworkUrl(small));
  assert.ok(sources.srcSet?.includes(`${sameOriginArtworkUrl(small)} 250w`));
  assert.ok(!sources.srcSet?.includes("320w"));
  assert.ok(sources.srcSet?.split(", ").every(source => source.startsWith("/api/v2/image?url=")));
});

test("unrecognized providers, signed URLs and local image capabilities retain their exact source", () => {
  for (const raw of ["/bloom/covers/sakura-light-480.webp", "blob:https://sakura.example/fixture", "https://i.scdn.co/image/fixture", "https://res.cloudinary.com/example/image/upload/v1/cover.jpg", cover + "?signature=exact", cover + "#unchanged", cover.replace("cdn-images.dzcdn.net", "dzcdn.net.attacker.invalid"), cover.replace("https://", "https://user:password@"), cover.replace("https://", "http://"), "//cdn-images.dzcdn.net/cover.jpg", "not a URL"]) {
    assert.deepEqual(responsiveArtworkSources(raw), {src:raw, srcSet:undefined}, raw);
  }
  assert.deepEqual(responsiveArtworkSources(null), {src:null, srcSet:undefined});
});

test("saved catalog data warms artist portraits, album covers and unseen rows with one reusable sleeve", () => {
  const portrait = cover.replace("/cover/", "/artist/");
  const result = resourceArtworkPaths({recordings: [{coverUrl: cover, artistImageUrl: portrait}], albums: [{coverUrl: cover}], artists: [{imageUrl: portrait}], coverUrls: [cover], artworkUrl: "/bloom/covers/sakura-light-480.webp"});
  assert.deepEqual(result, [sameOriginArtworkUrl(cover.replace("1000x1000", "640x640")), sameOriginArtworkUrl(portrait.replace("1000x1000", "640x640")), "/bloom/covers/sakura-light-480.webp"]);
});

test("artwork warmup ignores private fields, invalid hosts and cycles while preserving signed providers", () => {
  const data: Record<string, unknown> = {avatar: "https://private.invalid/user", coverUrl: "https://attacker.invalid/cover.jpg", artistImageUrl: "https://user:password@i.scdn.co/image/one", imageUrl: "https://i.scdn.co/image/one?signature=exact", coverUrls: ["/api/v2/profile", "blob:https://sakura.example/private"]}; data.self = data;
  assert.deepEqual(resourceArtworkPaths(data), [sameOriginArtworkUrl("https://i.scdn.co/image/one?signature=exact")]);
  assert.equal(resourceArtworkPaths(Array.from({length: 300}, (_, index) => ({coverUrl: `https://i.scdn.co/image/${index}`}))).length, 300);
});
