// ── cf.tlsClientKeyExchangeGroup, from the edge to three readers ────────────
// /whoareyou/values.html, /whoareyou.json and /garage/pqc all report the group
// this visitor's TLS handshake used. The Worker judges the name once; the pqc
// page only words the verdict, so its own script runs here against the Worker's
// own answer. Values: Cloudflare's changelog of 2026-12-15.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { handleWhoareyouJson, handleWhoareyouValues, VALUES_URL } from "../whoareyou.ts";

const PQC_PAGE = readFileSync(new URL("../../pages/garage/pqc.html", import.meta.url), "utf8");

function request(path, group?: string) {
  const req = new Request("https://aadhar.sh" + path);
  const cf: Record<string, string> = { tlsVersion: "TLSv1.3" };
  if (group !== undefined) cf.tlsClientKeyExchangeGroup = group;
  // defineProperty, since workerd's Request.cf is a read-only getter.
  Object.defineProperty(req, "cf", { value: cf });
  return req;
}

const feed = async (group?: string) => (await handleWhoareyouJson(request("/whoareyou.json", group), {}, {})).json();

async function htmlRow(group?: string) {
  const body = await (await handleWhoareyouValues(request(VALUES_URL, group), {}, {})).text();
  return body.match(/<dt>TLS key exchange<\/dt>\s*<dd>(.*?)<\/dd>/)?.[1];
}

const jsonRow = (body) => body.groups.find((g) => g.title === "Transport & security").fields.find((f) => f.k === "TLS key exchange");

// Runs the page's inline script with only #pqc-kex in the document, so its other
// demos return at their own missing mounts.
async function pageSays(answer) {
  const script = PQC_PAGE.match(/<script>\n([\s\S]*?)<\/script>/)?.[1] ?? "";
  const mount = { textContent: "" };
  const fetched: string[] = [];
  const document = { getElementById: (id) => (id === "pqc-kex" ? mount : null) };
  const fetch = async (url) => {
    fetched.push(url);
    return answer();
  };
  runInNewContext(script, { document, fetch });
  await setImmediate();
  assert.deepEqual(fetched, ["/whoareyou.json"]);
  return mount.textContent;
}

const CASES = [
  {
    name: "a hybrid group",
    group: "X25519MLKEM768",
    kind: "post-quantum",
    row: 'X25519MLKEM768 <span class="dim">(hybrid post-quantum)</span>',
    page: "Post-quantum. Your connection used X25519MLKEM768, so its keys don't rest on classical math alone.",
  },
  ...["X25519", "P-256", "NONE"].map((group) => ({
    name: `the classical ${group}`,
    group,
    kind: "classical",
    row: `${group} <span class="dim">(classical)</span>`,
    page: `Classical. Cloudflare reports the group as ${group}. Your browser may not offer X25519MLKEM768, or a proxy in between may have ended TLS for it.`,
  })),
  // UNK doesn't prove the exchange was classical, and neither does a name this
  // Worker has never seen.
  ...["UNK", "SecP256r1MLKEM768"].map((group) => ({
    name: `the undecidable ${group}`,
    group,
    kind: "unknown",
    row: `${group} <span class="dim">(can&#39;t tell whether it was post-quantum)</span>`,
    page: `Unknown. Cloudflare reported ${group} for your connection, which doesn't say whether it was post-quantum.`,
  })),
];

for (const { name, group, kind, row, page } of CASES) {
  test(`${name} reads the same on /whoareyou and its JSON`, async () => {
    const body = await feed(group);
    assert.deepEqual(body.keyExchange, { group, kind });
    assert.deepEqual(jsonRow(body), { k: "TLS key exchange", v: group });
    assert.equal(await htmlRow(group), row);
  });
  test(`/garage/pqc words ${name} from the Worker's answer`, async () => {
    const body = await feed(group);
    assert.equal(await pageSays(() => Response.json(body)), page);
  });
}

test("a request with no group says so, and the JSON's row list leaves it out", async () => {
  const body = await feed();
  assert.deepEqual(body.keyExchange, { group: null, kind: "unknown" });
  assert.equal(jsonRow(body), undefined);
  assert.equal(await htmlRow(), 'not reported <span class="dim">(can&#39;t tell whether it was post-quantum)</span>');
});

test("/garage/pqc says a request with no group can't be judged", async () => {
  const body = await feed();
  assert.equal(
    await pageSays(() => Response.json(body)),
    "Unknown. Cloudflare reported no group for your connection, which doesn't say whether it was post-quantum.",
  );
});

test("/garage/pqc says it couldn't read the answer when /whoareyou.json isn't JSON", async () => {
  assert.equal(await pageSays(() => new Response("<h1>502</h1>", { status: 502 })), "Couldn't read your connection's key exchange from here.");
});
