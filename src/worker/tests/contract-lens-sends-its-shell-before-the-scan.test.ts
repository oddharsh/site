// ── /lens?url= sends the shell first, and the scan after it ──────────────────
// Until 2026-12-26 handleLens awaited the page fetch and every probe before it
// returned a Response, so a shared link stayed blank until the slowest probe
// ended. streamLensShell now sends everything the URL alone decides, then the
// panes. What it sends in the end has to be the page the buffered render makes.
import { setImmediate } from "node:timers/promises";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { DESKTOP_CHROME, DESKTOP_FIRST_FRAME } from "../lib/desktop.ts";
import { LENS_DONE_CSS, LENS_VS_DONE_CSS, LENS_WAIT_CSS } from "../lens-css.ts";
import { handleLens, renderLensShell, streamLensShell } from "../lens.ts";

// lensInspect parses HTML with HTMLRewriter (Bun and workerd), so test:node
// skips the cases that finish a scan.
const needsParser = { skip: typeof HTMLRewriter === "undefined" && "needs bun's HTMLRewriter" };
// A finished scan also asks for DNS records, through the global fetch rather
// than OUTBOUND_TRANSPORT.
const noDnsRecords = () => routeFetch({ "https://cloudflare-dns.com/": () => Response.json({ Status: 3 }) });

const STATE = { view: "both", lens: "anatomy", counterfactuals: {} };
const HTML = '<!doctype html><title>Hi</title><p>$& $1 <!--lens-hole--> Hello</p><script>"</script>';

/** Bodies that are the wrong shape for whichever file asked. */
const HOSTILE = [
  "",
  "null",
  "[]",
  "0",
  '"text"',
  '{"Answer":[null,1]}',
  '{"paths":[null],"skills":{},"tools":7,"linkset":null,"info":[],"keys":"x"}',
  '[{"location":null},null,3]',
  "User-agent\nAllow\n:\nUser-agent: *\nDisallow: *$*$\nSitemap: ::\nContent-Signal: =,=",
  "User-agent: *\nSitemap: https://elsewhere.example/map.xml",
  HTML,
  '<!doctype html><html lang><head><title></title><meta name=robots><meta property=og:title><link rel=alternate><base href="::"><script type="application/ld+json">{"@graph":[null,1,{"@type":[]}]}</script>',
  '<script type="application/ld+json">{broken</script><h1><h2></h1><img><a href="javascript:"><form toolname><input>\u2028\ud800</form>',
  "<".repeat(2000) + "<!--" + "<p".repeat(500),
] as const;

type Transport = (url: string, init?: RequestInit) => Promise<Response>;
const site: Transport = async (url) =>
  url.endsWith(".example/")
    ? new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } })
    : new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } });

async function envWith(transport: Transport, more = {}) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return { RN_SIGNING_KEY_JWK: JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)), OUTBOUND_TRANSPORT: transport, ...more };
}

const lens = (query: Record<string, string>, env: unknown) => handleLens(new Request("https://aadhar.sh/lens?" + new URLSearchParams(query)), env, {});

/** The page the buffered render makes from the scan this one carries. */
async function buffered(html: string, target: string, state: unknown) {
  const data = html.match(/<script type="application\/json" id="lx-initial-data">([\s\S]*?)<\/script>/);
  assert.ok(data, "the page carries no scan");
  return (await renderLensShell(JSON.parse(data[1]), state, target)).text();
}

/** A streamed page with what only it carries taken out, and its desktop back behind the window. */
function settled(html: string, doneCss = LENS_DONE_CSS) {
  const wait = /<p class="lx-spin lx-wait" id="lx-wait" role="status">(?:(?!<\/p>)[\s\S])*<\/p>/;
  assert.match(html, wait);
  const done = `<style>${doneCss}</style>`;
  for (const part of [LENS_WAIT_CSS, done, DESKTOP_CHROME]) assert.equal(html.split(part).length, 2);
  return html
    .replace(wait, "")
    .replace(LENS_WAIT_CSS, "")
    .replace(done, "")
    .replace('href="#lx-wait"', 'href="#axp-first"')
    .replace(DESKTOP_CHROME, "")
    .replace(DESKTOP_FIRST_FRAME, "")
    .replace("  </main>\n</div>\n", (end) => end + DESKTOP_CHROME);
}

test("the shell reaches the visitor while the scanned site has yet to answer", async () => {
  let asked = () => {};
  const waiting = new Promise<string>((resolve) => {
    asked = () => resolve("blank until the site answers");
  });
  const env = await envWith(() => {
    asked();
    return new Promise(() => {}); // a site that never answers
  });
  const firstBytes = lens({ url: "https://slow.example/" }, env).then(async (response) => {
    const reader = response.body?.getReader();
    const { value } = (await reader?.read()) ?? {};
    return new TextDecoder().decode(value);
  });
  const first = await Promise.race([firstBytes, waiting]);
  assert.notEqual(first, "blank until the site answers");
  assert.ok(first.includes('value="https://slow.example/"'), "the address bar names the target");
  assert.match(
    first,
    />Fetching https:\/\/slow\.example\/ as AadharshBot, then checking its agent surfaces&hellip;<span class="lx-late">[^<]*<a href="">Try again<\/a><\/span><\/p>$/,
  );
});

test("a finished stream is the buffered page plus the waiting line", needsParser, async () => {
  using _fetch = noDnsRecords();
  const env = await envWith(site);
  for (const [query, state] of [
    [{}, STATE],
    [
      { view: "machine", lens: "terms" },
      { view: "machine", lens: "terms", counterfactuals: {} },
    ],
    [
      { view: "delta", cf: "markdown,ech" },
      { view: "delta", lens: "anatomy", counterfactuals: { markdown: true, ech: true } },
    ],
  ] as const) {
    const url = "https://differential.example/";
    const html = await (await lens({ url, ...query }, env)).text();
    assert.ok(html.includes("<b>200</b>"));
    assert.equal(settled(html), await buffered(html, url, state));
  }
});

test("a target that spells the marker cannot split the page", async () => {
  const url = 'https://x.example/"><!--lens-hole-->$&';
  const html = await (await streamLensShell(url, STATE, async () => ({ ok: false, error: "<!--lens-hole-->" }))).text();
  assert.equal(settled(html), await buffered(html, url, STATE));
});

test("a refused, failed or finished scan answers the status and headers it always did", needsParser, async () => {
  using _fetch = noDnsRecords();
  const spent = { LENS_RL_INSPECT: { limit: async () => ({ success: false }) } };
  for (const [url, env, says] of [
    ["https://headers.example/", await envWith(site), "<b>200</b>"],
    ["http://127.0.0.1/", await envWith(site), '<span class="err">Failed:</span>'],
    ["https://headers.example/", await envWith(site, spent), "Lens lookups are rate-limited to 30/min"],
    ["https://headers.example/", await envWith(async () => Promise.reject(new Error("reset"))), '<span class="err">Failed:</span>'],
  ] as const) {
    const response = await lens({ url }, env);
    const shell = await renderLensShell();
    assert.equal(response.status, 200);
    assert.deepEqual(Object.fromEntries(response.headers), {
      ...Object.fromEntries(shell.headers),
      "cache-control": "no-store, must-revalidate",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    });
    const html = await response.text();
    assert.ok(html.includes(says), `${url} does not say ${says}`);
    assert.ok(html.endsWith("</body>\n</html>"));
  }
});

test("nothing a site sends makes the scan throw once the headers are gone", needsParser, async () => {
  const seeds = Number(process.env.LENS_FUZZ_SEEDS ?? 60);
  const logged: unknown[] = [];
  const { error } = console;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    for (let seed = 1; seed <= seeds; seed++) {
      let state = seed;
      const pick = <T>(from: readonly T[]): T => {
        state = (Math.imul(state, 48271) >>> 0) % 2147483647;
        return from[state % from.length];
      };
      const answer = async (url: string) => {
        const status = pick([200, 200, 200, 200, 204, 301, 401, 403, 404, 429, 500, 503]);
        const kind = pick(["throw", "text", "text", "text", "bytes", "cut"]);
        if (kind === "throw") throw pick([new Error("reset"), new DOMException("late", "TimeoutError"), new Error("")]);
        const headers = new Headers({ "content-type": pick(["text/html", "TEXT/HTML; charset=nope", "application/json", "text/markdown", "image/png", ""]) });
        headers.set(
          pick(["link", "x-robots-tag", "content-security-policy", "www-authenticate", "content-encoding", "x-frame-options", "tdm-reservation"]),
          pick(["<>; rel", "frame-ancestors", ",;=", "br", "1", "none, , all"]),
        );
        if (status === 301) headers.set("location", pick(["/", "//", "http://127.0.0.1/", url]));
        const text = pick(HOSTILE);
        const cut = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.error(new Error("cut"));
          },
        });
        const body = kind === "bytes" ? Uint8Array.from([0xff, 0xfe, 0, 0xc3, 0x28, 0xed, 0xa0, 0x80]) : kind === "cut" ? cut : text;
        return new Response(status === 204 ? null : body, { status, headers });
      };
      using _fetch = routeFetch({ "https://cloudflare-dns.com/": () => answer("https://cloudflare-dns.com/") });
      const broken = async () => Promise.reject(new Error("binding down"));
      const more = pick([{}, { LENS_RL_INSPECT: { limit: broken } }, { RN_KV: { get: broken, put: broken } }]);
      // The page itself answers, or most seeds would stop at its status line.
      const env = await envWith(
        async (url) => (url.endsWith(".example/") && seed % 4 ? new Response(pick(HOSTILE), { headers: { "content-type": "text/html" } }) : answer(url)),
        more,
      );
      const html = await (await lens({ url: `https://seed${seed}.example/` }, env)).text();
      assert.deepEqual(logged, [], `seed ${seed}`);
      assert.ok(html.endsWith("</body>\n</html>"), `seed ${seed}`);
    }
  } finally {
    console.error = error;
  }
});

test("a scan that throws still ends the page, with the error in the status bar", async () => {
  const logged: unknown[] = [];
  const { error } = console;
  console.error = (...args: unknown[]) => void logged.push(args[0]);
  try {
    const response = await streamLensShell("https://throws.example/", STATE, () => Promise.reject(new Error("no <key>")));
    const html = await response.text();
    assert.ok(html.includes('<span class="err">Failed:</span> <span>The lens failed: no &lt;key&gt;</span>'));
    assert.ok(html.endsWith("</body>\n</html>"));
  } finally {
    console.error = error;
  }
  assert.deepEqual(logged, ["lens shell: the scan threw after its headers were sent"]);
});

test("a body nobody reads starts no scan, and a visitor who leaves mid-scan rejects nothing", async () => {
  let scans = 0;
  let finish = (_payload: unknown) => {};
  let begin = () => {};
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const scan = () => {
    scans++;
    begin();
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const unread = await streamLensShell("https://head.example/", STATE, scan);
  await unread.body?.cancel();
  assert.equal(scans, 0);

  const rejections: unknown[] = [];
  const note = (reason: unknown) => void rejections.push(reason);
  process.on("unhandledRejection", note);
  try {
    const left = await streamLensShell("https://left.example/", STATE, scan);
    const reader = left.body?.getReader();
    await reader?.read();
    // workerd pulls for a waiting read, where Bun pulls once the first chunk is
    // taken, so keep a read waiting the way a connected visitor does (2026-12-26).
    const next = reader?.read();
    await started;
    assert.equal(scans, 1);
    await reader?.cancel();
    assert.equal((await next)?.done, true);
    finish({ ok: false, error: "late" });
    // Unhandled rejections are reported once the microtask queue is empty.
    await setImmediate();
  } finally {
    process.off("unhandledRejection", note);
  }
  assert.deepEqual(rejections, []);
});

test("GET /lens?url=A&vs=B streams the head-to-head shell before either site answers, and settles to the buffered page", needsParser, async () => {
  using _fetch = noDnsRecords();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const env = await envWith(async (url) => {
    await gate;
    return site(url);
  });

  const left = "https://left.example/";
  const right = "https://right.example/";
  const response = await lens({ url: left, vs: right }, env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store, must-revalidate");
  assert.equal(response.headers.get("x-robots-tag"), "noindex");

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.equal(first.done, false);
  const chunk1 = decoder.decode(first.value, { stream: true });
  assert.ok(chunk1.includes(`value="${left}"`), "address bar names left target");
  assert.ok(chunk1.includes(`value="${right}"`), "vs bar names right target");
  assert.ok(chunk1.includes('class="lx-addr lx-addr-vs" id="lx-addr-vs"'), "vs row is visible in chunk 1");
  assert.ok(chunk1.includes('<link rel="expect" href="#lx-wait" blocking="render">'));
  assert.match(
    chunk1,
    />Comparing https:\/\/left\.example\/ and https:\/\/right\.example\/ as AadharshBot&hellip;<span class="lx-late">[^<]*<a href="">Try again<\/a><\/span><\/p>$/,
  );

  const restPromise = (async () => {
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  })();
  release();
  const full = chunk1 + (await restPromise);
  assert.ok(full.includes("Head-to-head"));
  assert.ok(full.includes("left.example"));
  assert.ok(full.includes("right.example"));
  assert.ok(full.endsWith("</body>\n</html>"));

  // A compare stream with a marker-spelling target must still settle cleanly to the buffered render.
  const payload = { ok: false, error: "<!--lens-hole-->" };
  const badLeft = 'https://a.example/"><!--lens-hole-->$&';
  const badRight = 'https://b.example/"><!--lens-hole-->';
  const streamed = await (await streamLensShell(badLeft, STATE, async () => payload, { vsValue: badRight })).text();
  const expected = await (await renderLensShell(null, STATE, badLeft, { vsValue: badRight, payload })).text();
  assert.equal(settled(streamed, LENS_VS_DONE_CSS), expected);
});

test("cancelling a streamed /lens?url= response aborts the in-flight crawl signal", needsParser, async () => {
  let resolveSignal = (_signal: AbortSignal) => {};
  const started = new Promise<AbortSignal>((resolve) => {
    resolveSignal = resolve;
  });
  const urls: string[] = [];
  const env = await envWith(async (url, init) => {
    urls.push(url);
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } });
    }
    const signal = init!.signal!;
    resolveSignal(signal);
    return await new Promise<Response>((_res, rej) => {
      if (signal.aborted) {
        rej(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });

  const response = await lens({ url: "https://cancel.example/" }, env);
  const reader = response.body!.getReader();
  await reader.read();
  const next = reader.read();
  const crawlSignal = await started;
  assert.equal(crawlSignal.aborted, false);

  await reader.cancel();
  assert.equal((await next).done, true);
  assert.equal(crawlSignal.aborted, true, "cancelling the stream must abort the upstream crawl");
  assert.deepEqual(urls, ["https://cancel.example/robots.txt", "https://cancel.example/"]);
});

test("HEAD /lens?url= and HEAD /lens?url=A&vs=B answer headers without starting any crawl", async () => {
  let fetches = 0;
  const env = await envWith(async () => {
    fetches++;
    return new Response("ok");
  });
  const queries: Record<string, string>[] = [{ url: "https://head.example/" }, { url: "https://left.example/", vs: "https://right.example/" }];
  for (const query of queries) {
    const response = await handleLens(new Request("https://aadhar.sh/lens?" + new URLSearchParams(query), { method: "HEAD" }), env, {});
    assert.equal(response.status, 200);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("cache-control"), "no-store, must-revalidate");
    assert.equal(response.headers.get("x-robots-tag"), "noindex");
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  }
  assert.equal(fetches, 0, "HEAD must not trigger any third-party fetch");
});
