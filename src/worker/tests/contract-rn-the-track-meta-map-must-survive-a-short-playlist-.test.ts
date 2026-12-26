// ── rn: the track-meta map must survive a SHORT playlist read ────────
import { testGlobals, ROOT, TRACKS, assert, assertFullDocument, context, kvForTracks, readFile, test } from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import {
  ART_VERSION,
  WARM_MAX_URLS,
  artUrls,
  artWarmList,
  canonicalArtUrl,
  cronEnrichTracks,
  handleRnArt,
  handleRnTracks,
  handleRnTracksHtml,
  renderTrackListHtml,
  spotifyArtHash,
  warmArtCache,
} from "../rn.ts";
import { diffAroundRows, handleAroundChangesJson, readAroundChanges } from "../around.ts";
import {
  handleLensBrowser,
  handleLensFetch,
  handleLensShot,
  lensDetectWebmcp,
  lensFieldEvidence,
  lensParseCloudflareAgentScore,
  renderLensShell,
} from "../lens.ts";
import { mapWithConcurrency, readResponseCapped } from "../lib/crawl.ts";
import { installTracing } from "../lib/trace.ts";

// ── rn: the track-meta map must survive a SHORT playlist read ────────
// Regression, 2026-08-15. The prune deleted any entry missing from
// `payload.tracks`, and `shouldStore` accepts any non-empty payload, so one
// truncated playlist embed stored a 6-track playlist as the whole thing and
// took 15 covers with it. Absence from a single read is not evidence.

function metaEnv({ tracks, meta, seed = {}, metadata = {} }: { tracks; meta; seed?; metadata?: Record<string, unknown> }) {
  // KV metadata per key, as a put leaves it: a put without `metadata` clears
  // it, which is the half of the real contract the SWR stamp depends on.
  const metas = new Map<string, unknown>(Object.entries(metadata));
  const store = new Map<string, string>([
    ["playlist-id", "0raTdu2MZH4dNvfG5keVAL"],
    ["tracks:0raTdu2MZH4dNvfG5keVAL", JSON.stringify({ tracks, playlist_id: "0raTdu2MZH4dNvfG5keVAL" })],
    ["trackmeta:v1", JSON.stringify(meta)],
    ...Object.entries(seed).map(([k, v]): [string, string] => [k, JSON.stringify(v)]),
  ]);
  // One entry per get(), holding the key or the key ARRAY it was called with.
  // The charge the ledger makes is per CALL, so the call shape is the thing a
  // test here can actually check.
  const reads: any[] = [];
  // The key of every put(), in order.
  const puts: string[] = [];
  const decode = (raw, t) => {
    if (raw === undefined) return null;
    return t === "json" || t?.type === "json" ? JSON.parse(raw) : raw;
  };
  return {
    store,
    reads,
    puts,
    env: {
      RN_KV: {
        // The bulk contract as Cloudflare documents it: an array of keys answers
        // with a Map carrying EVERY requested key, null where nothing is stored.
        // A fake that took an array and answered one value would report the
        // collapse as working while production read nothing.
        get: async (k, t) => {
          reads.push(k);
          if (!Array.isArray(k)) return decode(store.get(k), t);
          assert.ok(k.length <= 100, "a bulk read carries at most 100 keys");
          return new Map(k.map((key) => [key, decode(store.get(key), t)]));
        },
        // Bulk getWithMetadata answers a Map of { value, metadata } per key.
        getWithMetadata: async (k, t) => {
          reads.push(k);
          const one = (key) => ({ value: decode(store.get(key), t), metadata: metas.get(key) ?? null });
          if (!Array.isArray(k)) return one(k);
          assert.ok(k.length <= 100, "a bulk read carries at most 100 keys");
          return new Map(k.map((key) => [key, one(key)]));
        },
        put: async (k, v, opts) => {
          puts.push(k);
          store.set(k, v);
          metas.set(k, opts?.metadata ?? null);
        },
      },
    },
    metas,
  };
}

const metaFor = (ids) => Object.fromEntries(ids.map((id) => [id, { image_url: `https://i.scdn.co/image/${id}`, artists: [], seen: Date.now() }]));

test("a SHORT playlist read cannot delete track meta", async () => {
  const all = ["a", "b", "c", "d", "e", "f", "g", "h"];
  // the payload has regressed to two tracks; the map still holds all eight,
  // each last seen a day ago
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const meta = metaFor(all);
  for (const id of all) meta[id].seen = dayAgo;
  const { store, env } = metaEnv({ tracks: [{ id: "a" }, { id: "b" }], meta });
  await cronEnrichTracks(env, null);
  const after = JSON.parse(store.get("trackmeta:v1")!);
  assert.deepEqual(Object.keys(after).sort(), all, "a short read must delete nothing");
  for (const id of all) assert.equal(after[id].image_url, `https://i.scdn.co/image/${id}`, `${id} keeps its cover`);
  // The tick did run: the two tracks it read are stamped now, and the six it
  // did not see keep the stamp they had.
  for (const id of ["a", "b"]) assert.ok(after[id].seen > dayAgo, `${id} was seen on this read`);
  for (const id of ["c", "d", "e", "f", "g", "h"]) assert.equal(after[id].seen, dayAgo, `${id} keeps its old stamp`);
});

test("the enrich write keeps the playlist's SWR stamp, so a tick never marks it stale", async () => {
  // swrKV keeps freshness in the key's metadata and reads a missing stamp as
  // stale. The cron rewrote `tracks:<pid>` with a bare put, so every tick
  // wiped the stamp and the next visitor paid a background re-scrape. The
  // stamp names when the PLAYLIST was read; this pass did not read it, so the
  // stamp must come through unchanged rather than be re-minted.
  const readAt = Date.now() - 10 * 60 * 1000;
  const { store, metas, puts, env } = metaEnv({
    tracks: [{ id: "a" }],
    meta: metaFor(["a"]),
    metadata: { "tracks:0raTdu2MZH4dNvfG5keVAL": { t: readAt } },
  });
  const result = await cronEnrichTracks(env, null);
  assert.equal(result.ok, true);
  // The payload really was rewritten (the cover is projected in), so the
  // stamp below survived a write rather than the absence of one.
  const payload = JSON.parse(store.get("tracks:0raTdu2MZH4dNvfG5keVAL")!);
  assert.equal(payload.tracks[0].image_url, "https://i.scdn.co/image/a");
  assert.deepEqual(metas.get("tracks:0raTdu2MZH4dNvfG5keVAL"), { t: readAt });
  assert.deepEqual(puts, ["tracks:0raTdu2MZH4dNvfG5keVAL"], "the map did not move, so only the payload is written");
});

// ── a tick writes only what moved ────────────────────────────────────
// Production, 6.5 days to 2026-12-26: 310 of 312 ticks changed nothing and
// still made both puts, 51% of every RN_KV write. The clock is fixed so `seen`
// can sit exactly on the restamp edge.
const PAYLOAD_KEY = "tracks:0raTdu2MZH4dNvfG5keVAL";
const TICK_AT = Date.UTC(2026, 11, 26, 12, 7);
const DAY_MS = 86_400_000;
const COVER_A = "https://i.scdn.co/image/a";

// Runs one tick at TICK_AT and answers what the ledger charged for it.
async function tickAt(fixture: ReturnType<typeof metaEnv>) {
  const realNow = Date.now;
  const attributes: Record<string, unknown> = {};
  Date.now = () => TICK_AT;
  installTracing({
    enterSpan: (_name, run) =>
      run({
        setAttribute(key, value) {
          attributes[key] = value;
        },
        end() {},
        isTraced: true,
      }),
  });
  try {
    assert.equal((await cronEnrichTracks(fixture.env, null)).ok, true);
  } finally {
    installTracing(null);
    Date.now = realNow;
  }
  return attributes["budget.spent"];
}

// One track whose payload already carries everything the map knows about it.
const convergedEnv = (meta) => metaEnv({ tracks: [{ id: "a", image_url: COVER_A, artists: [] }], meta, metadata: { [PAYLOAD_KEY]: { t: 1_798_000_000_000 } } });

test("a converged tick makes no put, and the value and stamp stay as they were", async () => {
  const fixture = convergedEnv({ a: { image_url: COVER_A, artists: [], seen: TICK_AT - 30 * 60 * 1000 } });
  const { store, metas, puts } = fixture;
  const before = new Map(store);
  const spent = await tickAt(fixture);
  assert.deepEqual(puts, []);
  assert.equal(spent, 1, "the setup read is the only charge");
  assert.deepEqual(store, before);
  assert.deepEqual(metas.get(PAYLOAD_KEY), { t: 1_798_000_000_000 });
});

test("a live entry is restamped at 1 day and not a millisecond sooner", async () => {
  const under = convergedEnv({ a: { image_url: COVER_A, artists: [], seen: TICK_AT - DAY_MS + 1 } });
  await tickAt(under);
  assert.deepEqual(under.puts, []);

  const at = convergedEnv({ a: { image_url: COVER_A, artists: [], seen: TICK_AT - DAY_MS } });
  const spent = await tickAt(at);
  assert.deepEqual(at.puts, ["trackmeta:v1"]);
  assert.equal(spent, 2, "the setup read and 1 put");
  assert.deepEqual(JSON.parse(at.store.get("trackmeta:v1")!), { a: { image_url: COVER_A, artists: [], seen: TICK_AT } });
});

test("a prune, a `checked` mark and a dropped malformed entry each write the map alone", async () => {
  const live = { image_url: COVER_A, artists: [], seen: TICK_AT };
  const pruned = convergedEnv({ a: live, gone: { image_url: null, artists: [], seen: TICK_AT - 31 * DAY_MS } });
  await tickAt(pruned);
  assert.deepEqual(pruned.puts, ["trackmeta:v1"]);
  assert.deepEqual(JSON.parse(pruned.store.get("trackmeta:v1")!), { a: live });

  // An artist Spotify has no photo for: the read changes `checked` and nothing
  // the payload shows.
  const artist = { id: "x", name: "X", spotify_url: "https://open.spotify.com/artist/x", image_url: null };
  const checked = metaEnv({
    tracks: [{ id: "a", image_url: COVER_A, artists: [artist] }],
    meta: { a: { ...live, artists: [artist] } },
    seed: { "artist:x": { name: "X", image_url: null } },
  });
  await tickAt(checked);
  assert.deepEqual(checked.puts, ["trackmeta:v1"]);
  assert.deepEqual(JSON.parse(checked.store.get("trackmeta:v1")!), { a: { ...live, artists: [{ ...artist, checked: TICK_AT }] } });

  // The parse drops `junk` before the compare, so this fails if the map is
  // compared with its own parsed copy.
  const malformed = convergedEnv({ a: live, junk: 5 });
  await tickAt(malformed);
  assert.deepEqual(malformed.puts, ["trackmeta:v1"]);
  assert.deepEqual(JSON.parse(malformed.store.get("trackmeta:v1")!), { a: live });
});

test("an entry unseen past the age window is pruned, so the map stays bounded", async () => {
  const stale = 31 * 24 * 60 * 60 * 1000;
  const meta = metaFor(["a", "b"]);
  meta.b.seen = Date.now() - stale; // dropped from the playlist a month ago
  const { store, env } = metaEnv({ tracks: [{ id: "a" }], meta });
  await cronEnrichTracks(env, null);
  const after = JSON.parse(store.get("trackmeta:v1")!);
  assert.deepEqual(Object.keys(after), ["a"], "only the long-unseen entry goes");
});

test("an entry written before `seen` existed is stamped, never dropped", async () => {
  const meta = { a: { image_url: "https://i.scdn.co/image/a", artists: [] } }; // no `seen`
  const { store, env } = metaEnv({ tracks: [{ id: "a" }], meta });
  await cronEnrichTracks(env, null);
  const after = JSON.parse(store.get("trackmeta:v1")!);
  assert.ok(after.a, "the upgrade must not become the outage it prevents");
  assert.equal(typeof after.a.seen, "number");
});

test("the enrich tick reads KV in bulk, so its cost does not scale with artists", async () => {
  // A KV read is a subrequest, and this pass used to spend one per pending
  // artist. Cloudflare charges a bulk read of up to 100 keys as ONE operation
  // against that ceiling, so the property worth pinning is the CALL COUNT: it
  // must not move when the pending set grows.
  const artistIds = ["p", "q", "r", "s", "t"];
  const seed = Object.fromEntries(artistIds.map((a) => [`artist:${a}`, { name: a.toUpperCase(), image_url: `https://i.scdn.co/image/${a}` }]));
  const meta = {
    a: {
      image_url: "https://i.scdn.co/image/a",
      seen: Date.now(),
      artists: artistIds.map((id) => ({ id, name: id.toUpperCase(), image_url: null })),
    },
  };
  const { store, reads, env } = metaEnv({ tracks: [{ id: "a" }], meta, seed });
  await cronEnrichTracks(env, null);

  // playlist id, then the two setup keys together, then all five artists
  // together. Five separate artist reads is the shape this replaced.
  assert.deepEqual(
    reads,
    ["playlist-id", ["tracks:0raTdu2MZH4dNvfG5keVAL", "trackmeta:v1"], artistIds.map((id) => `artist:${id}`)],
    "the tick must read three times regardless of how many artists are pending",
  );

  // And the cache hits still land, which is what makes the collapse free rather
  // than merely cheap: no artist was scraped, so no fetch left the isolate.
  const after = JSON.parse(store.get("trackmeta:v1")!);
  for (const a of after.a.artists) {
    assert.equal(a.image_url, `https://i.scdn.co/image/${a.id}`, `${a.id} keeps its photo`);
  }
});

test("the artist slots go to live tracks, and an artist with no photo stops asking", async () => {
  // Production, 2026-09-27: after a playlist swap 24 of 38 map entries were a
  // retired playlist's, kept for the 30-day window, and the slot walk ran in
  // map order, so their artists took slots ahead of the live ones. And
  // `scarletchoir`, an artist with no Spotify photo, was cached as a null image,
  // which `!a.image_url` read as pending on every tick for good.
  const now = Date.now();
  const staleArtists = ["s1", "s2", "s3", "s4", "s5", "s6"];
  const meta = {
    // map order is insertion order, so the retired entry is walked first
    gone: {
      image_url: "https://i.scdn.co/image/gone",
      seen: now,
      artists: staleArtists.map((id) => ({ id, name: id, image_url: null })),
    },
    live: {
      image_url: "https://i.scdn.co/image/live",
      seen: now,
      artists: [
        { id: "nophoto", name: "scarletchoir", image_url: null },
        { id: "x", name: "X", image_url: null },
      ],
    },
  };
  const seed = {
    "artist:nophoto": { name: "scarletchoir", image_url: null },
    "artist:x": { name: "X", image_url: "https://i.scdn.co/image/x" },
  };
  const { store, reads, env } = metaEnv({ tracks: [{ id: "live" }], meta, seed });
  await cronEnrichTracks(env, null);

  assert.deepEqual(reads[2], ["artist:nophoto", "artist:x"], "only live tracks' artists take slots; a retired playlist's six would have filled all of them");
  const after = JSON.parse(store.get("trackmeta:v1")!);
  const [nophoto, x] = after.live.artists;
  assert.equal(x.image_url, "https://i.scdn.co/image/x", "the live artist lands in one tick");
  assert.equal(nophoto.image_url, null);
  assert.equal(typeof nophoto.checked, "number", "a read that found no photo is recorded as read");
  const payload = JSON.parse(store.get("tracks:0raTdu2MZH4dNvfG5keVAL"));
  assert.ok(
    payload.tracks[0].artists.every((a) => !("checked" in a)),
    "bookkeeping stays out of /rn/tracks",
  );

  // The next tick has nothing left to ask about, so it makes no artist read.
  reads.length = 0;
  await cronEnrichTracks(env, null);
  assert.equal(reads.length, 2, `a settled artist must not be read again: ${JSON.stringify(reads)}`);

  // CONTROL: once the mark is older than the artist cache's TTL, it lapses, so
  // an artist who later uploads a photo is picked up again.
  const aged = JSON.parse(store.get("trackmeta:v1")!);
  aged.live.artists[0].checked = now - 31 * 24 * 60 * 60 * 1000;
  store.set("trackmeta:v1", JSON.stringify(aged));
  reads.length = 0;
  await cronEnrichTracks(env, null);
  assert.deepEqual(reads[2], ["artist:nophoto"], "an expired mark puts the artist back in the queue");
});

test("the published key directory advertises only what the bot signs with", async () => {
  const dir = JSON.parse(await readFile(new URL("./public/.well-known/http-message-signatures-directory", ROOT), "utf8"));
  // Advertising a key we no longer sign with is the dangling-pointer problem
  // the DNS-AID note refuses for `_a2a`: it passes a scanner and misleads a
  // verifier that goes looking for the label. Since sig2 came back
  // (2026-10-01) the rule is enforced per request: the Worker serves the AKP
  // entry only while it can sign with that key, and filters it out otherwise.
  // contract-web-bot-auth-sig2-signs-ml-dsa-natively pins both halves; what is
  // left here is that no published key carries private material.
  for (const key of dir.keys) assert.equal(key.d ?? key.priv, undefined, `the published ${key.kty} key must never carry its private half`);
  const ed = dir.keys.find((k) => k.kty === "OKP" && k.crv === "Ed25519");
  assert.ok(ed, "directory must publish the ed25519 key the bot signs sig1 with");
  assert.equal(ed.alg, "EdDSA");
  assert.equal(ed.use, "sig");
  assert.equal(Buffer.from(ed.x, "base64url").length, 32);
  assert.equal(ed.d, undefined, "a published key must never carry the seed");
});

test("bounded response reads report truncation without buffering the tail", async () => {
  const capped = await readResponseCapped(new Response("abcdef"), 3);
  assert.equal(capped.text, "abc");
  assert.equal(capped.bytesRead, 3);
  assert.equal(capped.truncated, true);

  const exact = await readResponseCapped(new Response("abc"), 3);
  assert.equal(exact.text, "abc");
  assert.equal(exact.truncated, false);
});

test("bounded response reads cancel stalled producers and never report aborted prefixes", async () => {
  for (const alreadyAborted of [false, true]) {
    const controller = new AbortController();
    const reason = new Error("read budget exhausted");
    let cancelled;
    let drained;
    const stalled = new Promise((resolve) => {
      drained = resolve;
    });
    const response = new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode("partial"));
        },
        // Pulled once the reader has taken "partial" and waits for more; it never
        // answers, so the read stalls until the abort cancels it.
        pull() {
          drained();
          return new Promise(() => {});
        },
        cancel(error) {
          cancelled = error;
        },
      }),
    );
    if (alreadyAborted) controller.abort(reason);
    const read = readResponseCapped(response, 100, controller.signal);
    if (!alreadyAborted) {
      await stalled;
      controller.abort(reason);
    }
    await assert.rejects(read, (error) => error === reason);
    assert.equal(cancelled, reason, "the producer receives the caller's cancellation");
    await assert.rejects(readResponseCapped(new Response(null), 100, controller.signal), (error) => error === reason);
  }
});

test("scheduled crawl fan-out respects its concurrency cap", async () => {
  let active = 0;
  let peak = 0;
  const output = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (value) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
    active--;
    return value * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(output, [2, 4, 6, 8, 10]);
});

test("Change Radar reports normalized field and bounded-content changes", () => {
  const changes = diffAroundRows(
    { status: 200, title: "New title", body_hash: "b", robots: "allow" },
    { status: 200, title: "Old title", body_hash: "a", robots: "allow" },
  );
  assert.deepEqual(changes, [
    { field: "title", before: "Old title", after: "New title" },
    { field: "content", detail: "bounded response sample changed" },
  ]);
});

test("Change Radar keeps the latest two observations per target", async () => {
  const db = {
    prepare() {
      return {
        async all() {
          return {
            results: [
              { target: "https://example.com/", name: "Example", observed_at: 2000, status: 503, title: null, body_hash: null, robots: "allow" },
              { target: "https://example.com/", name: "Example", observed_at: 1000, status: 200, title: "Example", body_hash: "a", robots: "allow" },
            ],
          };
        },
      };
    },
  };
  const payload = await readAroundChanges({ RESTORE_DB: db });
  assert.equal(payload.available, true);
  assert.equal(payload.changes.length, 1);
  assert.equal(payload.changes[0].changes[0].field, "status");
});

test("Change Radar remains a stable public JSON surface without D1", async () => {
  const response = await handleAroundChangesJson(new Request("https://aadhar.sh/around/changes.json"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /^application\/json/);
  assert.equal((await response.json()).available, false);
});

test("Lens shell is a complete document, not a fragment", () => {
  const response = renderLensShell();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /^text\/html/);
  return response.text().then(assertFullDocument);
});

test("Lens shell states the past, present, and future argument before the instrument", async () => {
  const html = await renderLensShell().text();
  assert.match(html, /The semantic web asked publishers to mark meaning/);
  assert.match(html, /today's models scrape the human page/);
  assert.match(html, /the next web must decide how machines act/);
  assert.doesNotMatch(html, /6-minute tour|Demo path/);
});

test("Lens state facts link to the evidence, not publication homepages", async () => {
  const html = await renderLensShell().text();
  const links = [...html.matchAll(/<div class="lx-sow-src"><a href="([^"]+)"/g)].map((match) => new URL(match[1].replaceAll("&amp;", "&")));

  assert.equal(links.length, 6, "every state-of-the-web card must carry one source");
  for (const url of links) {
    assert.equal(url.protocol, "https:", `${url.href} must be a public source`);
    if (url.hostname === "www.x402scan.com") {
      assert.equal(url.pathname, "/", "x402scan's homepage is the live statistics dashboard");
    } else {
      assert.notEqual(url.pathname, "/", `${url.href} is a publication homepage, not evidence`);
    }
  }
});

test("Lens dialogs leave layout and hit testing when closed", async () => {
  const html = await renderLensShell().text();
  assert.match(html, /\.lx-sow-dialog\s*\{[^}]*display:none[^}]*\}/);
  assert.match(html, /\.lx-sow-dialog\[open\]\s*\{[^}]*display:flex[^}]*\}/);
  assert.doesNotMatch(html, /<dialog[^>]*\sopen(?:\s|=|>)/i);
});

test("track HTML renderer emits rows only", () => {
  const html = renderTrackListHtml(TRACKS).html;
  assert.match(html, /^<li\b/);
  assert.match(html, /np-title/);
  assert.match(html, /A &lt;song&gt;/);
  assert.doesNotMatch(html, /<(?:!doctype|html|head|body)\b/i);
});

test("the tracks fragment answers as an island, marker and all, even in its error state", async () => {
  // The homepage's island script swaps a body in only when it carries x-island,
  // because an edge error page is also text/html. A missing KV binding is the
  // cheapest way to reach the fragment's honest error state: it must still be
  // an island response, and the script's r.ok check is what keeps it out.
  const res = await handleRnTracksHtml(new Request("https://aadhar.sh/rn/tracks.html"), {}, { waitUntil() {} });
  assert.equal(res.headers.get("x-island"), "1");
  assert.equal(res.headers.get("x-rn-fragment"), null, "one marker, the island convention's");
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  assert.ok(res.status >= 400, "a failed read is not a 2xx, so the page keeps its placeholder");
  assert.match(res.headers.get("cache-control") ?? "", /max-age=30/, "an error state caches briefly, not for the playlist's 5 minutes");
  assert.match(await res.text(), /class="np-empty"/);
});

test("Spotify art collapses onto one host, and only where it is safe to", () => {
  const hash = "ab67616d00001e026b458d1409d938dad4e3ba2c";
  // every alias lands on the canonical host, path untouched
  for (const host of ["image-cdn-fa", "image-cdn-ak", "image-cdn-zz9"]) {
    assert.equal(canonicalArtUrl(`https://${host}.spotifycdn.com/image/${hash}`), `https://i.scdn.co/image/${hash}`);
  }
  // already canonical is a no-op, so applying it at both scrape and emit is safe
  assert.equal(canonicalArtUrl(`https://i.scdn.co/image/${hash}`), `https://i.scdn.co/image/${hash}`);
  // anything the rewrite was not proven safe for passes through UNCHANGED. a
  // wrong rewrite is a broken image; the untouched value is one that already works.
  for (const keep of [
    "https://mosaic.scdn.co/640/abc", // different scdn service
    "https://image-cdn-fa.spotifycdn.com/other/xyz", // right host, not an /image/ path
    "https://evil.example.com/image/abc", // unrelated host
    "not-a-url", // unparseable
    "",
    null,
    undefined,
  ])
    assert.equal(canonicalArtUrl(keep), keep);
});

const ART_HASH_A = "ab67616d00001e026b458d1409d938dad4e3ba2c";

test("art URLs are derived from the hash, whatever alias it arrived under", () => {
  for (const host of ["i.scdn.co", "image-cdn-fa.spotifycdn.com", "image-cdn-ak.spotifycdn.com"]) {
    assert.equal(spotifyArtHash(`https://${host}/image/${ART_HASH_A}`), ART_HASH_A);
  }
  // null means "emit no browser image", so every unrecognized shape has to land
  // here rather than produce a /rn/art/ URL that would 404 or a CSP-blocked
  // third-party frame.
  for (const no of [
    "https://mosaic.scdn.co/640/abc",
    `https://evil.example.com/image/${ART_HASH_A}`,
    "https://i.scdn.co/image/NOTHEX",
    "https://i.scdn.co/image/ab67616d", // too short
    `https://i.scdn.co/image/${ART_HASH_A}extra`, // too long
    "not-a-url",
    "",
    null,
    undefined,
  ])
    assert.equal(spotifyArtHash(no), null);

  const u = artUrls(`https://i.scdn.co/image/${ART_HASH_A}`);
  assert.equal(u.src, `/rn/art/${ART_HASH_A}-240-${ART_VERSION}.avif`);
  // The warm tier and browser tier are the SAME URL. Keeping a JPEG fallback
  // and 120w candidate beside it is what let repeated hover reconstruction turn
  // one cover into an unbounded list of image work in the 2026-08-11 HAR.
  assert.equal(u.warm, `/rn/art/${ART_HASH_A}-240-${ART_VERSION}.avif`);
  assert.equal(u.src, u.warm);
  assert.equal("srcset" in u, false);
  assert.equal(artUrls("https://mosaic.scdn.co/640/abc"), null);
});

// 40 lowercase hex, the shape ART_HASH demands, and injective in n so no two
// fixtures can collide and quietly weaken a dedupe or cap assertion.
const artHash = (n) => n.toString(16).padStart(40, "0");

test("the art warm list covers first, dedupes, and skips what cannot be re-hosted", () => {
  const payload = {
    tracks: [
      // Two tracks sharing one album cover, so the dedupe has something to do.
      { image_url: `https://i.scdn.co/image/${artHash(1)}`, artists: [{ image_url: `https://image-cdn-fa.spotifycdn.com/image/${artHash(3)}` }] },
      { image_url: `https://i.scdn.co/image/${artHash(1)}`, artists: [{ image_url: `https://i.scdn.co/image/${artHash(4)}` }] },
      { image_url: `https://i.scdn.co/image/${artHash(2)}`, artists: [] },
      // A collage cover and an artist with no picture: neither can be re-hosted,
      // so neither may appear. A /rn/art/ URL for these would 404 on hover.
      { image_url: "https://mosaic.scdn.co/640/abc", artists: [{ image_url: null }] },
    ],
  };
  const urls = artWarmList(payload, "https://aadhar.sh");

  assert.deepEqual(urls, [
    `https://aadhar.sh/rn/art/${artHash(1)}-240-${ART_VERSION}.avif`,
    `https://aadhar.sh/rn/art/${artHash(2)}-240-${ART_VERSION}.avif`,
    `https://aadhar.sh/rn/art/${artHash(3)}-240-${ART_VERSION}.avif`,
    `https://aadhar.sh/rn/art/${artHash(4)}-240-${ART_VERSION}.avif`,
  ]);
  // Covers ahead of artist pictures, because the cap truncates the tail and a
  // row is a far bigger hover target than the artist name inside it.
  assert.ok(
    urls.indexOf(`https://aadhar.sh/rn/art/${artHash(2)}-240-${ART_VERSION}.avif`) <
      urls.indexOf(`https://aadhar.sh/rn/art/${artHash(3)}-240-${ART_VERSION}.avif`),
  );

  // Every warmed URL must be one handleRnArt will actually serve, or the warm
  // spends a subrequest and a transformation to cache a 404.
  for (const u of urls) {
    assert.match(new URL(u).pathname, /^\/rn\/art\/[0-9a-f]{40}-(120|240)-\d{1,4}\.(avif|jpg)$/);
  }

  assert.deepEqual(artWarmList({ tracks: [] }, "https://aadhar.sh"), []);
  assert.deepEqual(artWarmList(null, "https://aadhar.sh"), []);
});

test("the art warm is capped, so one long playlist cannot drain the subrequest budget", () => {
  const many = {
    tracks: Array.from({ length: 60 }, (_, i) => ({
      image_url: `https://i.scdn.co/image/${artHash(i)}`,
      artists: [{ image_url: `https://i.scdn.co/image/${artHash(i + 100)}` }],
    })),
  };
  const urls = artWarmList(many, "https://aadhar.sh");
  assert.equal(urls.length, WARM_MAX_URLS);
  // The list cap bounds the work a playlist anyone can lengthen asks for. It
  // does NOT bound the subrequests: a cold URL costs up to 3, so 40 is past 50
  // on its own, and the warm's ledger is what keeps it under (tested below).
  assert.ok(WARM_MAX_URLS <= 50);
});

// REGRESSION. The first version of the warm probed urls[0] and returned early on
// a cache hit, assuming the set is only ever warmed as a set. It is not: one
// HOVER warms one URL, /rn/art is immutable for a year, and the first track's
// cover is the likeliest thing to be hovered first. Measured in production
// 2026-08-10 on the shipped build — urls[0] was `hit`, and 11 of 13 artist
// images the warm should have covered were still cold.
//
// This drives the real handleRnArt against a fake cache and a fake upstream,
// because the bug lived in the interaction between the two, and a test of
// artWarmList alone could never have seen it.
test("the art warm attempts every URL even when one is already cached", async () => {
  const store = new Map();
  const hadCaches = "caches" in globalThis;
  const realCaches = testGlobals.caches;
  testGlobals.caches = {
    default: {
      async match(req) {
        const r = store.get(req.url);
        return r ? r.clone() : undefined;
      },
      async put(req, res) {
        store.set(req.url, res);
      },
    },
  };
  using _fetch = routeFetch({
    "https://i.scdn.co/image/": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } }),
  });

  try {
    const payload = {
      tracks: [
        { image_url: `https://i.scdn.co/image/${artHash(1)}`, artists: [{ image_url: `https://i.scdn.co/image/${artHash(2)}` }] },
        { image_url: `https://i.scdn.co/image/${artHash(3)}`, artists: [] },
      ],
    };
    const urls = artWarmList(payload, "https://aadhar.sh");
    assert.equal(urls.length, 3);

    // The exact production state: ONE url already warm because somebody hovered
    // it. The old guard read that as "the whole set is warm" and did nothing.
    store.set(urls[0], new Response(new Uint8Array([9]), { status: 200 }));

    const waits: any[] = [];
    const res = await warmArtCache(payload, new Request("https://aadhar.sh/rn/tracks.html"), {}, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);

    assert.equal(res.already, 1, "the pre-warmed URL must report as already cached, not as work done");
    assert.equal(res.warmed, 2, "a warm colo entry must not stop the other URLs from being warmed");
    assert.equal(res.failed, 0);
    for (const u of urls) assert.ok(store.has(u), `${u} was never warmed`);
  } finally {
    if (hadCaches) testGlobals.caches = realCaches;
    else delete testGlobals.caches;
  }
});

// REGRESSION. Until 2026-10-09 anything that wasn't a hit counted as `warmed`,
// so the 502 handleRnArt answers when every fetch throws (the subrequest cap, in
// production) and the untransformed fallback it never stores both read as work
// done. A CDG trace threw "Too many subrequests" under a span reading warmed 40.
test("the art warm counts a failed or untransformed cover as such, never as warmed", async () => {
  const store = new Map();
  const hadCaches = "caches" in globalThis;
  const realCaches = testGlobals.caches;
  testGlobals.caches = {
    default: {
      async match(req) {
        const r = store.get(req.url);
        return r ? r.clone() : undefined;
      },
      async put(req, res) {
        store.set(req.url, res);
      },
    },
  };
  // Cover 1 transforms. Cover 2's transform fails and the plain fetch works,
  // which is the Images fallback. Cover 3 throws on every fetch, as a spent
  // subrequest budget does.
  const ok = () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
  using _fetch = routeFetch({
    [`https://i.scdn.co/image/${artHash(3)}`]: () => {
      throw new Error("Too many subrequests by single Worker invocation.");
    },
    [`https://i.scdn.co/image/${artHash(2)}`]: (_request, init) => (init?.cf?.image ? new Response("9422", { status: 403 }) : ok()),
    "https://i.scdn.co/image/": ok,
  });

  try {
    const payload = { tracks: [1, 2, 3].map((n) => ({ image_url: `https://i.scdn.co/image/${artHash(n)}`, artists: [] })) };
    const waits: any[] = [];
    const res = await warmArtCache(payload, new Request("https://aadhar.sh/rn/tracks.html"), {}, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);

    assert.deepEqual(res, { warmed: 1, already: 0, untransformed: 1, failed: 1, skipped: 0, spent: 9 });
    assert.equal(store.size, 1, "only the transformed cover may reach the cache");
  } finally {
    if (hadCaches) testGlobals.caches = realCaches;
    else delete testGlobals.caches;
  }
});

// The Workers Free quota as the platform enforces it: cache.match, cache.put
// and fetch all draw on the same 50 per invocation, and the 51st throws.
// Local workerd enforces no cap (gotcha 36), so this fake is the only place the
// warm's arithmetic meets the real ceiling before production.
function cappedArtPlatform(cached: string[] = []) {
  const store = new Map(cached.map((u): [string, Response] => [u, new Response(new Uint8Array([9]), { status: 200 })]));
  let calls = 0;
  const spend = () => {
    if (++calls > 50) throw new Error("Too many subrequests by single Worker invocation.");
  };
  const caches = {
    default: {
      async match(req) {
        spend();
        const r = store.get(req.url);
        return r ? r.clone() : undefined;
      },
      async put(req, res) {
        spend();
        store.set(req.url, res);
      },
    },
  };
  const fetch = async () => {
    spend();
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  return { store, caches, fetch, calls: () => calls };
}

async function warmOnPlatform(platform, payload) {
  const hadCaches = "caches" in globalThis;
  const realCaches = testGlobals.caches;
  testGlobals.caches = platform.caches;
  using _fetch = routeFetch({ "https://i.scdn.co/image/": platform.fetch });
  try {
    const waits: any[] = [];
    const res = await warmArtCache(payload, new Request("https://aadhar.sh/rn/tracks.html"), {}, { waitUntil: (p) => waits.push(p) });
    // allSettled, because a refused cache.put rejects inside waitUntil, and
    // that unhandled rejection is exactly what production reported as an Issue.
    const settled = await Promise.allSettled(waits);
    return { res, rejected: settled.filter((s) => s.status === "rejected").length };
  } finally {
    if (hadCaches) testGlobals.caches = realCaches;
    else delete testGlobals.caches;
  }
}

const fortyCovers = { tracks: Array.from({ length: 40 }, (_, i) => ({ image_url: `https://i.scdn.co/image/${artHash(i + 1)}`, artists: [] })) };

// REGRESSION, 2026-10-30. The warm fanned out all 40 URLs at once, so a cold
// colo spent 40 calls on cache.match, 10 on transforms, and had none left for
// a single cache.put. 120 of 120 production traces read warmed 9-10, already 0:
// the span counted puts the platform refused, and the warm stored nothing.
test("a cold art warm stays under the subrequest cap and stores every cover it calls warmed", async () => {
  const platform = cappedArtPlatform();
  const { res, rejected } = await warmOnPlatform(platform, fortyCovers);

  assert.equal(rejected, 0, "no cache.put may be refused by the cap");
  // The ledger has to match what the platform counted, or its arithmetic is
  // wrong somewhere a later change will find the hard way.
  assert.equal(platform.calls(), res.spent, "the ledger must see every call the platform counted");
  assert.equal(res.spent, 50 - 8, "the warm spends the cap less its reserve, and no more");
  // Which lane lands the last affordable miss depends on interleaving, so the
  // split is bounded rather than pinned: 42 units buy 14 cold covers at 3 each,
  // less at most one wasted probe per other lane.
  assert.ok(res.warmed >= 12 && res.warmed <= 14, `warmed ${res.warmed}`);
  assert.equal(res.warmed + res.skipped, 40);
  assert.equal(res.failed, 0);
  assert.equal(platform.store.size, res.warmed, "every cover reported warmed must be in the cache");
});

// A hit costs 1, not 3. A ledger that reserved the worst case per URL would
// stop a fully warm colo a third of the way down, at the same URL every time.
test("a warm colo's art warm checks every URL, because a cache hit costs one call", async () => {
  const urls = artWarmList(fortyCovers, "https://aadhar.sh");
  const platform = cappedArtPlatform(urls);
  const { res } = await warmOnPlatform(platform, fortyCovers);

  assert.deepEqual(res, { warmed: 0, already: 40, untransformed: 0, failed: 0, skipped: 0, spent: 40 });
  assert.equal(platform.calls(), 40);
});

test("rendered track rows re-host recognized art and pass everything else through", () => {
  const { html } = renderTrackListHtml({
    tracks: [
      {
        title: "t",
        song_link_url: "https://song.link/x",
        duration_ms: 1000,
        image_url: `https://image-cdn-ak.spotifycdn.com/image/${ART_HASH_A}`,
        artists: [{ name: "a", spotify_url: "https://open.spotify.com/artist/1", image_url: `https://image-cdn-fa.spotifycdn.com/image/${ART_HASH_A}` }],
      },
    ],
  });
  assert.match(html, new RegExp(`data-track-image="/rn/art/${ART_HASH_A}-240-${ART_VERSION}\\.avif"`));
  assert.match(html, new RegExp(`data-artist-image="/rn/art/${ART_HASH_A}-240-${ART_VERSION}\\.avif"`));
  assert.doesNotMatch(
    html,
    /data-(?:track|artist)-imageset=|\/rn\/art\/[^" ]+\.jpg/,
    "each hover target must name the one warmed AVIF, not alternate browser resources",
  );
  // the whole point: a hover no longer reaches Spotify at all
  assert.doesNotMatch(html, /scdn\.co|spotifycdn\.com/);

  // art with no parseable hash emits NO image attribute at all. It used to fall
  // back to the Spotify URL, which was right while img-src still allowed those
  // hosts; now that it does not, that URL would render as a frame the browser
  // refuses to load. The row falls through to the text card instead.
  const odd = renderTrackListHtml({
    tracks: [{ title: "t", song_link_url: "https://song.link/x", image_url: "https://mosaic.scdn.co/640/abc", artists: [] }],
  }).html;
  assert.doesNotMatch(odd, /data-track-image/);
  assert.doesNotMatch(odd, /data-track-imageset/);
  assert.doesNotMatch(odd, /scdn\.co|spotifycdn\.com/);
  // the text card's inputs still have to survive, or "falls through to the text
  // card" is a claim about a card with nothing on it
  assert.match(odd, /data-track-title="t"/);
});

// (the CSP's img-src end of this bargain is asserted in
// contract-the-bundled-photo-pool.test.ts, alongside the other directives)

test("the art route 404s every shape that is not one it minted", async () => {
  // This grammar is the only thing between the route and an open image proxy,
  // so each rejection below is a way someone could otherwise aim it or burn the
  // monthly transformation allowance by hand.
  const bad = [
    `/rn/art/${ART_HASH_A}-999-${ART_VERSION}.avif`, // width not in the tier set
    `/rn/art/${ART_HASH_A}-240-${ART_VERSION}.png`, // format we do not mint
    `/rn/art/${ART_HASH_A}-240-${ART_VERSION}`, // no extension
    `/rn/art/${ART_HASH_A.toUpperCase()}-240-1.avif`, // uppercase hex
    "/rn/art/nothex-240-1.avif",
    `/rn/art/${ART_HASH_A}.avif`,
    "/rn/art/",
    `/rn/art/${ART_HASH_A}-240-1.avif/../../etc`,
  ];
  for (const p of bad) {
    const res = await handleRnArt(new Request(`https://aadhar.sh${p}`), {}, null);
    assert.equal(res.status, 404, `expected 404 for ${p}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `a 404 for ${p} must not be cacheable`);
  }
});

test("track endpoints keep JSON and HTML contracts independent of Accept", async () => {
  const env = { RN_KV: kvForTracks() };
  const request = new Request("https://aadhar.sh/rn/tracks", {
    headers: { accept: "text/html" },
  });
  const json = await handleRnTracks(request, env, context());
  assert.equal(json.status, 200);
  assert.match(json.headers.get("content-type") || "", /^application\/json/);
  assert.equal(json.headers.get("vary"), null);
  assert.deepEqual(await json.json(), TRACKS);

  const html = await handleRnTracksHtml(new Request("https://aadhar.sh/rn/tracks.html", { headers: { accept: "application/json" } }), env, context());
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type") || "", /^text\/html/);
  assert.equal(html.headers.get("vary"), null);
  const body = await html.text();
  assert.match(body, /^<li\b/);
  assert.doesNotMatch(body, /<(?:!doctype|html|head|body)\b/i);

  // Both representations say "read me, don't list me" with the header that can
  // actually say it. robots.txt used to try with `Disallow: /rn/tracks` while
  // four discovery surfaces pointed agents here, which blocked the fetch and so
  // blocked its own noindex.
  assert.equal(json.headers.get("x-robots-tag"), "noindex");
  assert.equal(html.headers.get("x-robots-tag"), "noindex");
});

test("Lens fetch keeps its JSON contract regardless of Accept", async () => {
  const json = await handleLensFetch(
    new Request("https://aadhar.sh/lens/fetch?url=javascript%3Aalert(1)", {
      headers: { accept: "text/html" },
    }),
    {},
    context(),
  );
  assert.equal(json.status, 400);
  assert.match(json.headers.get("content-type") || "", /^application\/json/);
  assert.equal(json.headers.get("vary"), null);
  assert.equal((await json.json()).ok, false);
});

test("Lens parses only Cloudflare's normalized readiness level from an MCP SSE answer", () => {
  const body =
    "event: message\ndata: " +
    JSON.stringify({
      jsonrpc: "2.0",
      id: "lens-cloudflare-score",
      result: { content: [{ type: "text", text: "## Result\n**Level 4/5 — Agent-Optimized**\n21 checks follow" }] },
    }) +
    "\n\n";
  assert.deepEqual(lensParseCloudflareAgentScore(body), {
    available: true,
    level: 4,
    score: 80,
    levelName: "Agent-Optimized",
    source: "Cloudflare Agent Readiness",
    sourceUrl: "https://isitagentready.com/",
  });
  assert.equal(lensParseCloudflareAgentScore("not a score"), null);
});

test("Lens caches only the completed Cloudflare score response, never progress or tool errors", async () => {
  const id = "lens-cloudflare-score";
  const result = { content: [{ type: "text", text: "Level 4/5 — Agent-Optimized" }] };
  const reply = { jsonrpc: "2.0", id, result };
  const frame = (value) =>
    JSON.stringify(value, null, 2)
      .split("\n")
      .map((line) => `data: ${line}\n`)
      .join("") + "\n";
  const noise =
    frame({ jsonrpc: "2.0", method: "notifications/progress", params: { message: "Level 1/5 — Working" } }) +
    frame({ ...reply, id: "another-scan", result: { content: [{ type: "text", text: "Level 2/5 — Other" }] } });
  const compact =
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"message":"Level 1/5 — Working"}}\n\n' + "data: " + JSON.stringify(reply) + "\n\n";
  for (const body of [
    noise + frame(reply),
    JSON.stringify(reply),
    compact,
    noise,
    noise + frame(reply).trimEnd(),
    frame({ ...reply, result: { ...result, isError: true } }),
    frame({ jsonrpc: "2.0", id, error: { message: "Level 5/5 — Failed" } }),
  ]) {
    const writes: any[] = [];
    using _fetch = routeFetch({
      "https://isitagentready.com/mcp": async (request) => {
        assert.equal((await request.json()).id, id);
        return new Response(body.replace(/\n/g, "\r\n"), { headers: { "content-type": body.startsWith("{") ? "application/json" : "text/event-stream" } });
      },
    });
    const response = await handleLensFetch(
      new Request("https://aadhar.sh/lens/fetch?mode=cloudflare&url=https://example.com"),
      {
        RN_KV: {
          get: async () => null,
          put: async (_key, value) => {
            writes.push(JSON.parse(value));
          },
        },
      },
      context(),
    );
    const payload = await response.json();
    const available = body === noise + frame(reply) || body === JSON.stringify(reply) || body === compact;
    assert.equal(payload.available, available);
    assert.equal(writes.length, available ? 1 : 0);
    if (available) {
      assert.equal(payload.level, 4);
      assert.equal(writes[0].score, 80);
    }
  }
});

test("Lens field evidence scores observed access without borrowing the standards rubric", () => {
  // Eight SCORED crawler identities, two of them refused, plus the two controls.
  // The controls must not move this number: they answer whether the instrument
  // got in, and a browser is not a bot identity that retrieved anything.
  const crawlers = Array.from({ length: 8 }, (_, i) => ({ status: i < 2 ? 403 : 200, blocked: i < 2, challenge: false }));
  const controls = [
    { role: "control", status: 200, blocked: false, challenge: false },
    { role: "control", status: 999, blocked: true, challenge: false },
  ];
  const field = lensFieldEvidence({
    status: 200,
    anatomy: { wordCount: 300 },
    agent: { strategy: { action: [], readable: ["markdown negotiation"], unknowns: [] } },
    botViews: [...controls, ...crawlers],
  });
  assert.deepEqual(
    field.components.map((component) => component.score),
    [100, 75, 100, 60],
  );
  assert.equal(field.overall, 84);

  const partial = lensFieldEvidence({ status: 200, anatomy: { wordCount: 300 }, agent: null, botViews: [...controls, ...crawlers.slice(0, 5)] });
  assert.equal(partial.overall, null, "missing evidence must leave the score unfinished, not reweight it");
});

test("Lens refuses to read crawler refusals as policy when no control got in", () => {
  // Every crawler 403s, which reads as a total AI block. It is only that if
  // something else got through: medium.com and quora.com answer 403 to Chrome
  // too, and grading them would report our own exclusion as their policy.
  const crawlers = Array.from({ length: 8 }, () => ({ status: 403, blocked: true, challenge: false }));
  const shut = lensFieldEvidence({
    status: 200,
    anatomy: { wordCount: 300 },
    agent: null,
    botViews: [{ role: "control", status: 403, blocked: true }, { role: "control", status: 403, blocked: true }, ...crawlers],
  });
  const shutBots = shut.components.find((c) => c.key === "sampledBots");
  assert.equal(shutBots.score, null, "with every control refused, crawler rows are not user-agent policy");
  assert.match(shutBots.detail, /no control identity/);

  // One control in, and the identical crawler rows become a real 0.
  const open = lensFieldEvidence({
    status: 200,
    anatomy: { wordCount: 300 },
    agent: null,
    botViews: [{ role: "control", status: 200, blocked: false }, { role: "control", status: 403, blocked: true }, ...crawlers],
  });
  assert.equal(open.components.find((c) => c.key === "sampledBots").score, 0, "a control got in, so the refusals are about the name");
});

test("Lens proxies Cloudflare's public scanner but stores only the normalized score", async () => {
  const writes: any[] = [];
  let upstream: any = null;
  using _fetch = routeFetch({
    "https://isitagentready.com/mcp": async (request) => {
      upstream = { url: request.url, body: await request.json() };
      return new Response(
        "data: " +
          JSON.stringify({
            jsonrpc: "2.0",
            id: "lens-cloudflare-score",
            result: { content: [{ type: "text", text: "**Level 5/5 -- Agent-Native**\nprivate report details" }] },
          }) +
          "\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const response = await handleLensFetch(
    new Request("https://aadhar.sh/lens/fetch?mode=cloudflare&url=https%3A%2F%2Fexample.com"),
    { RN_KV: { get: async () => null, put: async (key, value, options) => writes.push({ key, value, options }) } },
    context(),
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.score, 100);
  assert.equal(payload.level, 5);
  assert.equal(upstream.url, "https://isitagentready.com/mcp");
  assert.equal(upstream.body.params.arguments.url, "https://example.com/");
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0].value), {
    available: true,
    level: 5,
    score: 100,
    levelName: "Agent-Native",
    source: "Cloudflare Agent Readiness",
    sourceUrl: "https://isitagentready.com/",
  });
  assert.doesNotMatch(writes[0].value, /private report details/);
});

test("the WebMCP detector sees a CDN bridge, not just hand-written call sites", () => {
  // The detector read the document for `navigator.modelContext` and friends, which
  // finds a site that wrote its own tools and MISSES the far larger population that
  // flipped WebMCP on at their CDN: the loader tag is all that reaches the HTML, and
  // every registerTool call lives in the external module. That population grows by
  // dashboard toggle, so the blind spot widens on its own.
  const bridge = lensDetectWebmcp('<script type="module" src="/.webmcp/bridge.js" data-packs="c2pa,mcp-server-client"></script>');
  assert.equal(bridge.found, true, "an injected bridge loader is WebMCP");
  assert.equal(bridge.kind, "bridge");

  // Both spellings of the page API. Chrome 146 ships `document.modelContext`; the
  // earlier drafts (and this site's own retired inline block) used `navigator`.
  for (const marker of ["document.modelContext.registerTool({})", "navigator.modelContext.registerTool({})"]) {
    const hit = lensDetectWebmcp(`<script>${marker}</script>`);
    assert.equal(hit.found, true, `${marker} must register as WebMCP`);
    assert.equal(hit.kind, "inline", "a page that calls the API itself is not a bridge");
  }

  // The claim has to stay falsifiable: a page merely TALKING about WebMCP is not a
  // page serving it. /garage and /lwe are full of prose about specs the site does
  // not implement, and this detector runs over arbitrary third-party HTML.
  assert.equal(lensDetectWebmcp("<p>WebMCP is a browser standard for model context.</p>").found, false);
  assert.equal(lensDetectWebmcp("").found, false);
});

test("Lens Browser Run endpoint validates targets before invoking the binding", async () => {
  let called = false;
  const response = await handleLensBrowser(
    new Request("https://aadhar.sh/lens/browser?url=javascript%3Aalert(1)", {
      headers: { accept: "text/html" },
    }),
    {
      BROWSER: {
        quickAction: async () => {
          called = true;
        },
      },
    },
    context(),
  );
  assert.equal(response.status, 400);
  assert.equal(called, false);
  assert.match(response.headers.get("content-type") || "", /^application\/json/);
  assert.equal((await response.json()).ok, false);
});

test("both browser routes report an upstream 429 as a 429, not a bad gateway", async () => {
  // Production, 2026-08-06: /lens/browser answered 502 with a body carrying
  // {"code":2001,"message":"Rate limit exceeded"}. /lens/shot had already been
  // taught that Browser Run refusing US is not the scanned site failing; the
  // sibling route had not, so the same bug shipped on half the surface. On the
  // free plan (one Quick Action per 10s account-wide) this is the single most
  // likely response either route will ever get, and a 502 sends whoever reads it
  // to go inspect a third-party site that is perfectly healthy.
  const env = { BROWSER: { quickAction: async () => new Response('{"errors":[{"code":2001}]}', { status: 429 }) } };
  const url = "?url=https%3A%2F%2Fexample.com%2F";

  // TUPLES: inference widens the rows to (string | Function)[], so `handler` is
  // a union that includes string and stops being callable.

  const lensHandlers: Array<[name: string, handler: (req: Request, env: any, ctx: any) => Promise<Response>]> = [
    ["shot", handleLensShot],
    ["browser", handleLensBrowser],
  ];
  for (const [name, handler] of lensHandlers) {
    const response = await handler(new Request(`https://aadhar.sh/lens/${name}${url}`), env, context());
    assert.equal(response.status, 429, `/lens/${name} must pass the upstream 429 through as a 429`);
    // Retry-After is ours to promise only for our own 60s budgets; Browser Run's
    // window (per minute or per day) is not one this Worker can see.
    assert.equal(response.headers.get("retry-after"), null, `/lens/${name} must not quote our window for Browser Run's limit`);
    const body = await response.json();
    assert.equal(body.ok, false);
    // The message has to name OUR budget, since that is the thing the reader can
    // act on. Naming the target would be the same lie the 502 told.
    assert.match(body.error, /rate-limited|budget/i, `/lens/${name} must say whose limit was hit`);
  }
});

test("Lens Browser Run endpoint normalizes a snapshot into the comparison contract", async () => {
  let action;
  let payload;
  const response = await handleLensBrowser(
    new Request("https://aadhar.sh/lens/browser?url=https%3A%2F%2Fexample.com%2F"),
    {
      BROWSER: {
        async quickAction(name, input) {
          action = name;
          payload = input;
          return Response.json({
            result: {
              content: "<html><title>Rendered</title><body><p>hello</p></body></html>",
              markdown: "# hello",
              accessibilityTree: { role: "RootWebArea", children: [] },
              screenshot: "AAAA",
            },
            meta: { status: 200, title: "Rendered", url: "https://example.com/" },
          });
        },
      },
    },
    context(),
  );
  assert.equal(response.status, 200);
  assert.equal(action, "snapshot");
  assert.deepEqual(payload.formats, ["content", "screenshot", "markdown", "accessibilityTree"]);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.title, "Rendered");
  assert.equal(body.finalUrl, "https://example.com/");
  assert.equal(body.screenshot, "data:image/png;base64,AAAA");
  assert.equal(body.webmcp.status, "lab-required");
  assert.doesNotMatch(body.content, /__lens_webmcp_runtime__/);
});

test("Lens screenshot endpoint delegates PNG rendering to the Browser Run binding", async () => {
  let action;
  const png = new Uint8Array([137, 80, 78, 71]);
  const response = await handleLensShot(
    new Request("https://aadhar.sh/lens/shot?url=https%3A%2F%2Fexample.com%2F"),
    {
      BROWSER: {
        async quickAction(name) {
          action = name;
          return new Response(png, { headers: { "content-type": "image/png" } });
        },
      },
    },
    context(),
  );
  assert.equal(response.status, 200);
  assert.equal(action, "screenshot");
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);
});

test("neither browser route waits on a condition a live site never reaches", async () => {
  // `networkidle0` demands ZERO in-flight connections for 500ms, which any page
  // carrying analytics, ads, a websocket or a poll never reaches. The wait then
  // burns the whole timeout and Cloudflare discards a render it already had
  // (`422 / code 6002`). Both routes shipped it until 2026-08-07; measured
  // against production, theverge.com failed on BOTH at ~18.8s while the static
  // example.com passed, so the failure tracked the TARGET and read as flaky.
  //
  // This is pinned rather than left to review because the cost is invisible at
  // the call site: the setting is one word in a payload, the failure looks like
  // the scanned site being slow, and each timeout also spends 18s of a browser
  // budget that is 10 MINUTES PER DAY account-wide on the free plan.
  const captured: Record<string, any> = {};
  const env = {
    BROWSER: {
      async quickAction(name, input) {
        captured[name] = input;
        if (name === "screenshot") return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
        return Response.json({ result: { content: "<html></html>" }, meta: { status: 200 } });
      },
    },
  };
  const url = "?url=https%3A%2F%2Fexample.com%2F";
  await handleLensShot(new Request(`https://aadhar.sh/lens/shot${url}`), env, context());
  await handleLensBrowser(new Request(`https://aadhar.sh/lens/browser${url}`), env, context());

  assert.deepEqual(Object.keys(captured).sort(), ["screenshot", "snapshot"], "both routes must have reached the binding");
  for (const [action, payload] of Object.entries(captured)) {
    assert.notEqual(payload.gotoOptions.waitUntil, "networkidle0", `${action} must not wait for total network silence`);
    assert.equal(payload.gotoOptions.waitUntil, "networkidle2", `${action} must wait for the page to settle, not go silent`);
    assert.ok(payload.gotoOptions.timeout > 0, `${action} must keep a bounded timeout`);
  }
  // One object, so a later edit cannot fix one route and leave the other.
  assert.equal(captured.screenshot.gotoOptions, captured.snapshot.gotoOptions, "both routes must share one goto config");
});
