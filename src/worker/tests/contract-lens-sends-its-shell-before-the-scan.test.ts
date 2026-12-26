// ── /lens?url= sends the shell first, and the scan after it ──────────────────
// Until 2026-12-26 handleLens awaited the page fetch and every probe before it
// returned a Response, so a shared link stayed blank until the slowest probe
// ended. streamLensShell now sends everything the URL alone decides, then the
// panes. What it sends in the end has to be the page the buffered render makes.
import { setImmediate } from "node:timers/promises";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { LENS_WAIT_CSS } from "../lens-css.ts";
import { handleLens, renderLensShell, streamLensShell } from "../lens.ts";

// lensInspect parses HTML with HTMLRewriter (Bun and workerd), so test:node
// skips the cases that finish a scan.
const needsParser = { skip: typeof HTMLRewriter === "undefined" && "needs bun's HTMLRewriter" };
// A finished scan also asks for DNS records, through the global fetch rather
// than OUTBOUND_TRANSPORT.
const noDnsRecords = () => routeFetch({ "https://cloudflare-dns.com/": () => Response.json({ Status: 3 }) });

const STATE = { view: "both", lens: "anatomy", counterfactuals: {} };
const HTML = '<!doctype html><title>Hi</title><p>$& $1 <!--lens-hole--> Hello</p><script>"</script>';

type Transport = (url: string) => Promise<Response>;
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
function buffered(html: string, target: string, state: unknown) {
  const data = html.match(/<script type="application\/json" id="lx-initial-data">([\s\S]*?)<\/script>/);
  assert.ok(data, "the page carries no scan");
  return renderLensShell(JSON.parse(data[1]), state, target).text();
}

/** A streamed page with the three things only it carries taken out. */
function settled(html: string) {
  const wait = /<p class="lx-spin lx-wait" id="lx-wait" role="status">[^<]*<\/p>/;
  assert.match(html, wait);
  assert.ok(html.includes(LENS_WAIT_CSS));
  return html.replace(wait, "").replace(LENS_WAIT_CSS, "").replace('href="#lx-wait"', 'href="#axp-icons"');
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
  assert.ok(first.endsWith("Fetching https://slow.example/ as AadharshBot, then checking its agent surfaces&hellip;</p>"), first.slice(-200));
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
    const shell = renderLensShell();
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
