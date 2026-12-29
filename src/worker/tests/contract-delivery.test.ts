import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { codecArm, handleDelivery, observeDocument } from "../delivery.ts";

function sink() {
  const points: any[] = [];
  return {
    points,
    env: { SPECULATION: { writeDataPoint: (point) => points.push(point) }, CF_VERSION_METADATA: { id: "0123abcd-0010", tag: "", timestamp: "" } },
  };
}
const url = new URL("https://aadhar.sh/garage?ignored=1");
const headers = {
  "sec-fetch-dest": "document",
  "sec-purpose": "prefetch;prerender",
  "sec-speculation-tags": '"moderate"',
  referer: "https://aadhar.sh/?secret",
  "available-dictionary": ":" + Buffer.alloc(32, 1).toString("base64") + ":",
  "accept-encoding": "br, dcb, dcz",
};
const html = () =>
  new Response("hello", {
    headers: {
      "content-type": "text/html",
      "content-length": "5",
      "server-timing": "site;dur=4",
      link: '</a/page-family.01010101.dict>; rel="compression-dictionary"',
    },
  });
const payload = {
  context: "/|/garage|prerender-moderate|family|offer|unknown|0123abcd|both",
  view: "navigate|prerender|mobile|yes",
  coding: "dcz",
  values: [3, 5, 50000, 2, 13, 0],
};
const post = (body: string, extra = {}) =>
  new Request("https://aadhar.sh/ledger/delivery", { method: "POST", headers: { origin: url.origin, "sec-fetch-site": "same-origin", ...extra }, body });
test("the gateway observes a speculative document even when a cache supplies it, without changing its body or cached metadata", async () => {
  const { env, points } = sink();
  const cached = html();
  const out = observeDocument(new Request(url, { headers }), url, cached, env, "/a/page-family.01010101.dict");
  assert.equal(cached.headers.get("server-timing"), "site;dur=4");
  assert.equal(out.headers.get("server-timing"), 'site;dur=4, delivery;desc="' + payload.context + '"');
  assert.equal(await out.text(), "hello");
  assert.deepEqual(points[0].doubles, [1, 5, 1]);
  assert.equal(points[0].blobs[3], "prerender-moderate");
  assert.equal(points.length, 1, "unactivated prerender has no view");
  const res = await handleDelivery(post(JSON.stringify(payload)), env);
  assert.equal(res.status, 204);
  assert.deepEqual(points[1].blobs, [
    "view",
    "/",
    "/garage",
    "prerender-moderate",
    "family",
    "offer",
    "dcz",
    "0123abcd",
    "other",
    "navigate",
    "prerender",
    "mobile",
    "yes",
    "3",
    "both",
    "medium",
  ]);
  assert.deepEqual(points[1].doubles, [1, 5, 50000, 2, 13, 0, 1, 1]);
  assert.ok(!JSON.stringify(points).includes("secret"));
});

test("privacy controls, non-document requests, unknown tag values and absent lengths", () => {
  const { env, points } = sink();
  const excluded: Record<string, string>[] = [{ "sec-gpc": "1" }, { dnt: "1" }, { "sec-fetch-dest": "script" }];
  for (const extra of excluded) {
    const res = html();
    assert.equal(observeDocument(new Request(url, { headers: { ...headers, ...extra } }), url, res, env), res);
  }
  const response = html();
  response.headers.delete("content-length");
  observeDocument(
    new Request(url, { headers: { ...headers, "sec-speculation-tags": '"private"', referer: "https://example.com/secret" } }),
    url,
    response,
    env,
  );
  assert.deepEqual(points[0].blobs.slice(1, 5), ["entry", "/garage", "prerender", "other"]);
  assert.deepEqual(points[0].doubles, [1, 0, 0]);
  assert.equal(points.length, 1);
});

test("delivery POST drops untrusted fields, overlong bodies and cross-site writes and tolerates a missing sink", async () => {
  const { env, points } = sink();
  const body = JSON.stringify(payload);
  for (const r of [
    post("!"),
    post(" ".repeat(400) + body),
    post(body, { origin: "https://example.com" }),
    post(body, { "sec-fetch-site": "same-site" }),
    post(body, { "sec-gpc": "1" }),
    post(body.replace("/garage", "/private")),
    post(body.replace("50000", "-50000")),
    post(body.replace("mobile", "secret")),
  ]) {
    assert.equal((await handleDelivery(r, env)).status, 204);
  }
  assert.equal(points.length, 0);
  env.SPECULATION.writeDataPoint = () => {
    throw Error("unavailable");
  };
  assert.equal((await handleDelivery(post(body), env)).status, 204);
});

test("only the actual family dictionary request contributes acquisition bytes", () => {
  const { env, points } = sink();
  const dict = "/a/page-family.01010101.dict";
  const target = new URL(dict, url);
  for (const dest of ["empty", "dictionary"]) {
    const req = new Request(target, { headers: { "sec-fetch-dest": dest } });
    const res = new Response(null, { headers: { "content-length": "65", "content-encoding": "dcz" } });
    assert.equal(observeDocument(req, target, res, env, dict), res);
  }
  assert.deepEqual(
    points.map((p) => p.doubles),
    [[1, 65, 1]],
  );
  assert.equal(points[0].blobs[3], "dcz");
  const req = new Request(target, { headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" } });
  const res = new Response(null, { headers: { "content-length": "8351", "content-encoding": "br" } });
  observeDocument(req, target, res, env, dict);
  observeDocument(req, target, res, env, "/a/page-family.11111111.dict");
  assert.equal(points.length, 2);
  assert.deepEqual(points[1].doubles, [1, 8351, 1]);
});

test("randomize only unconditioned direct navigations with both formats and the full current family digest", () => {
  const target = new URL("https://aadhar.sh/garage");
  const pairs = { paths: ["/garage"], tag: "01".repeat(32) };
  const request = (extra: Record<string, string> = {}) =>
    new Request(target, {
      headers: {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "accept-encoding": "br, dcb, dcz",
        "available-dictionary": headers["available-dictionary"],
        ...extra,
      },
    });
  assert.equal(
    codecArm(request(), target, pairs, () => 0.499),
    "dcz",
  );
  assert.equal(
    codecArm(request(), target, pairs, () => 0.5),
    "dcb",
  );
  const never = () => {
    throw Error("ineligible request consumed a draw");
  };
  const exclusions: Record<string, string>[] = [
    { "sec-purpose": "prefetch;prerender" },
    { "if-none-match": '"v"' },
    { range: "bytes=0-4" },
    { "sec-gpc": "1" },
    { dnt: "1" },
    { "accept-encoding": "dcz" },
    { "accept-encoding": "dcz;q=0, dcb" },
    { "accept-encoding": "dcz, dcb, dcz;q=0" },
    { "sec-fetch-dest": "script" },
    { accept: "text/markdown" },
  ];
  for (const extra of exclusions) assert.equal(codecArm(request(extra), target, pairs, never), null);
  for (const candidate of [url, new URL("https://test.workers.dev/garage"), new URL("https://aadhar.sh/about")])
    assert.equal(codecArm(request(), candidate, pairs, never), null);
  assert.equal(codecArm(request(), target, { ...pairs, tag: pairs.tag.slice(0, 62) + "02" }, never), null);
  const normalized = request();
  Object.defineProperty(normalized, "cf", { value: { clientAcceptEncoding: "dcz" } });
  assert.equal(codecArm(normalized, target, pairs, never), null);
});

test("a fallback stays in its randomized arm in both server counts and browser views", async () => {
  const { env, points } = sink();
  const target = new URL("https://aadhar.sh/garage");
  const req = new Request(target, {
    headers: {
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "accept-encoding": "dcb, dcz",
      "available-dictionary": headers["available-dictionary"],
    },
  });
  const response = html();
  response.headers.set("content-encoding", "dcb");
  const out = observeDocument(req, target, response, env, "/a/page-family.01010101.dict", "dcz");
  assert.equal(out.headers.get("cdn-cache-control"), "no-store");
  assert.deepEqual(points[0].blobs.slice(4), ["dcz", "dcb"]);
  const context = out.headers.get("server-timing")?.split('"')[1];
  await handleDelivery(post(JSON.stringify({ ...payload, context, view: "navigate|network|desktop|yes", coding: "dcb" })), env);
  assert.equal(points[1].blobs[6], "dcb");
  assert.equal(points[1].blobs[16], "dcz");
});
