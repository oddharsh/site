// ── both MCP servers speak one protocol ─────────────────────────────
import { MODERN_META, assert, context, readFileSync, test } from "../../../tools/tests/contract-shared.ts";
import { MCP_SUPPORTED as MCP_SUPPORTED_VERSIONS } from "../lib/mcp-protocol.ts";
import { handleSiteMcp } from "../mcp.ts";

for (const server of ["site", "serendipity"]) {
  test(`${server} MCP rejects malformed envelopes before treating messages as notifications`, async () => {
    const { handleMcp } = await import("../../../serendipity/serendipity.ts");
    let calls = 0;
    const env = {
      MCP_RL_IMAGE_INSPECT: {
        limit: async () => {
          calls++;
          return { success: false };
        },
      },
    };
    const database = {
      prepare: () => ({
        all: async () => {
          calls++;
          return [];
        },
      }),
    };
    const post = (body) => {
      const request = new Request("https://aadhar.sh/mcp", { method: "POST", body: JSON.stringify(body) });
      return server === "site" ? handleSiteMcp(request, env, context()) : handleMcp(request, {}, database);
    };
    const notification = {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: server === "site" ? "image_inspect" : "list_contributors" },
    };
    const invalid = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    // An ID requests a reply even when the method's name says notifications.
    for (const method of ["unknown", "notifications/initialized"]) {
      const response = await post({ jsonrpc: "2.0", id: "reply", method });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        jsonrpc: "2.0",
        id: "reply",
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
    // Missing IDs only silence valid request envelopes. Invalid IDs must not
    // reach a tool, and cannot be echoed into a response's correlation field.
    for (const id of [true, false, {}, [], [1]]) {
      const response = await post({ ...notification, id });
      assert.equal(calls, 0, `invalid ID ${JSON.stringify(id)} reached a tool`);
      assert.deepEqual(await response.json(), invalid);
    }
    for (const body of [
      null,
      false,
      1,
      "hello",
      {},
      [],
      { method: "tools/list" },
      { jsonrpc: "1.0", method: "ping" },
      { jsonrpc: "2.0", method: 1 },
      { jsonrpc: "2.0", method: "" },
      ...[null, false, 1, "params"].map((params) => ({ jsonrpc: "2.0", method: "ping", params })),
    ]) {
      const response = await post(body);
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.deepEqual(await response.json(), invalid, JSON.stringify(body));
    }
    assert.equal(calls, 0);
    // A batch keeps errors for malformed entries while suppressing only its
    // notifications. A nested array is one invalid entry, not another batch.
    const response = await post([null, {}, [], notification, { jsonrpc: "2.0", method: "ping", id: "reply" }]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [invalid, invalid, invalid, { jsonrpc: "2.0", id: "reply", result: {} }]);
    assert.equal(calls, 1);
    for (const id of [null, 0, "", 1.5, "request"]) {
      for (const params of [undefined, {}, []]) {
        const response = await post({ jsonrpc: "2.0", method: "ping", id, params });
        assert.deepEqual(await response.json(), { jsonrpc: "2.0", id, result: {} });
      }
    }
    for (const body of [notification, [notification]]) {
      const response = await post(body);
      assert.equal(response.status, 202);
      assert.equal(await response.text(), "");
    }
    assert.equal(calls, 3, "valid notifications still execute exactly once each");
  });

  test(`${server} MCP answers tools/list in compact JSON`, async () => {
    const { handleMcp } = await import("../../../serendipity/serendipity.ts");
    const request = new Request("https://aadhar.sh/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const text = await (server === "site" ? await handleSiteMcp(request, {}, context()) : await handleMcp(request, {}, {})).text();
    const body = JSON.parse(text);
    assert.ok(body.result.tools.length > 5, "the control: this is a real catalog");
    assert.equal(text, JSON.stringify(body));
  });

  test(`${server} MCP validates notifications before dispatch and never replies to them`, async () => {
    const { handleMcp } = await import("../../../serendipity/serendipity.ts");
    let calls = 0;
    const env = {
      MCP_RL_IMAGE_INSPECT: {
        limit: async () => {
          calls++;
          return { success: false };
        },
      },
    };
    const database = {
      prepare: () => ({
        all: async () => {
          calls++;
          return [];
        },
      }),
    };
    const path = server === "site" ? "/mcp" : "/serendipity/mcp";
    const name = server === "site" ? "image_inspect" : "list_contributors";
    const post = (body, headers: Record<string, any> = {}) => {
      const request = new Request(`https://aadhar.sh${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...headers },
      });
      return server === "site" ? handleSiteMcp(request, env, context()) : handleMcp(request, {}, database);
    };
    const notification = { jsonrpc: "2.0", method: "tools/call", params: { name, ...MODERN_META } };
    const refusals = [
      { params: { name, _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } }, headers: {}, code: -32022, status: 400 },
      { params: { name, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }, headers: {}, code: -32602, status: 400 },
      { params: notification.params, headers: { "mcp-method": "tools/list" }, code: -32020, status: 200 },
      { params: notification.params, headers: { "mcp-name": "another_tool" }, code: -32020, status: 200 },
    ];
    for (const { params, headers, code, status } of refusals) {
      const blocked = { ...notification, params };
      for (const body of [blocked, [blocked]]) {
        const before = calls;
        const response = await post(body, headers);
        assert.equal(calls, before, `${code}: an id-less call reached the tool`);
        assert.equal(response.status, 202);
        assert.equal(await response.text(), "");
      }
      // Correlated requests still receive the existing error and HTTP status.
      const response = await post({ ...blocked, id: 0 }, headers);
      assert.equal(response.status, status);
      const reply = await response.json();
      assert.equal(reply.id, 0);
      assert.equal(reply.error.code, code);
      assert.equal(calls, 0);
    }

    // Silence is a reply policy, not permission to drop valid tool execution.
    for (const params of [{ name }, notification.params]) {
      const before = calls;
      const response = await post({ ...notification, params });
      assert.equal(calls, before + 1, "a valid legacy or modern notification must run once");
      assert.equal(response.status, 202);
      assert.equal(await response.text(), "");
    }
    for (const id of [null, 0, ""]) {
      const before = calls;
      const response = await post({ ...notification, id });
      assert.equal(calls, before + 1);
      assert.equal(response.status, 200);
      const reply = await response.json();
      assert.equal(reply.id, id, "an explicit null, zero or empty ID still requests a reply");
      if (server === "site") assert.equal(reply.result.isError, true, "the tool's rate limit still applies");
      else assert.deepEqual(reply.result.structuredContent, { contributors: [] });
    }
    const before = calls;
    const response = await post([
      notification,
      { ...notification, params: refusals[0].params },
      { ...notification, id: "reply" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "unknown" },
    ]);
    assert.equal(calls, before + 2, "only the two valid calls in a mixed batch may run");
    assert.equal(response.status, 200);
    assert.deepEqual(
      (await response.json()).map((reply) => reply.id),
      ["reply"],
    );
  });
}

// This origin publishes TWO MCP servers, /mcp and /serendipity/mcp. They share
// no data and no tools; they DO share the wire rules, via
// src/worker/lib/mcp-protocol.ts. Two servers on one origin speaking
// different dialects is the kind of bug a client author reports to you, so the
// conformance assertions run against both rather than against the site one.

test("the site and serendipity MCP servers agree on the 2026-07-28 wire rules", async () => {
  const { handleMcp } = await import("../../../serendipity/serendipity.ts");
  const post = (body, headers: Record<string, any> = {}) =>
    new Request("https://aadhar.sh/serendipity/mcp", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
  // The protocol-level methods touch no database, so a null `d` is enough.
  const call = async (body, headers?: any) => (await handleMcp(post(body, headers), {}, null)).json();
  const modern = {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };

  // server/discover: MUST exist, and must advertise the same version set as the
  // site server — a client that trusts one origin's answer should not find the
  // second server disagreeing about what the origin speaks.
  const disc = (await call({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { ...modern } })).result;
  assert.equal(disc.resultType, "complete");
  assert.equal(disc._meta["io.modelcontextprotocol/serverInfo"].name, "serendipity");
  assert.deepEqual(disc.supportedVersions, MCP_SUPPORTED_VERSIONS);
  assert.deepEqual(disc.capabilities, { tools: {} }, "serendipity exposes tools only, no resources");

  // The version gate, byte-identical to the site server's because it is the
  // same function.
  const refused = await call({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
  });
  assert.equal(refused.error.code, -32022);
  assert.deepEqual(refused.error.data.supported, MCP_SUPPORTED_VERSIONS);

  // Cache hints and resultType on every list surface.
  for (const method of ["tools/list", "resources/list", "resources/templates/list", "prompts/list"]) {
    const { result } = await call({ jsonrpc: "2.0", id: method, method, params: { ...modern } });
    assert.equal(result.resultType, "complete", `${method} must carry resultType`);
    assert.ok(result.ttlMs > 0, `${method} must carry ttlMs`);
    assert.equal(result.cacheScope, "public");
    assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "serendipity");
  }

  // The legacy door still opens, and still never hands back a modern version.
  for (const [asked, expected] of [
    ["2025-06-18", "2025-06-18"],
    ["2026-07-28", "2025-06-18"],
  ]) {
    const { result } = await call({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: asked } });
    assert.equal(result.protocolVersion, expected);
    assert.equal(result.serverInfo.name, "serendipity");
  }

  // The required-`_meta` rule, same function and therefore same verdict: a
  // modern request without clientCapabilities is malformed at 400, a legacy one
  // with no `_meta` at all is served at 200.
  const malformed = await handleMcp(
    post({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
    }),
    {},
    null,
  );
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32602);
  const legacyOk = await handleMcp(post({ jsonrpc: "2.0", id: 7, method: "tools/list" }), {}, null);
  assert.equal(legacyOk.status, 200);
  assert.ok((await legacyOk.json()).result.tools.length > 0);

  // Routing headers: checked when present, never required.
  assert.ok((await call({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { ...modern } })).result);
  const mismatch = await call({ jsonrpc: "2.0", id: 5, method: "tools/list", params: { ...modern } }, { "mcp-method": "tools/call" });
  assert.equal(mismatch.error.code, -32020);
});

test("neither MCP server keeps a private copy of the protocol constants", async () => {
  // The whole point of lib/mcp-protocol.ts is that there is ONE answer to "what
  // does this origin speak". A server that re-declares MCP_SUPPORTED locally
  // would pass every test above on the day it was written and drift later.
  for (const file of ["src/worker/mcp.ts", "serendipity/serendipity.ts"]) {
    const src = readFileSync(file, "utf8");
    assert.ok(/from ".*lib\/mcp-protocol\.(js|ts)"/.test(src), `${file} must import the shared protocol module`);
    assert.ok(!/^const MCP_SUPPORTED\s*=/m.test(src), `${file} re-declares MCP_SUPPORTED instead of importing it`);
    assert.ok(!/^const MCP_PROTOCOL\s*=/m.test(src), `${file} re-declares MCP_PROTOCOL instead of importing it`);
  }
});

test("Serendipity social reads overlap independent D1 queries", async () => {
  const { handleMcp } = await import("../../../serendipity/serendipity.ts");
  let active = 0;
  let peak = 0;
  const d = {
    prepare(sql) {
      const run = async (kind, args) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        active--;
        if (kind === "get" && sql.includes("WHERE a.name LIKE")) {
          const alice = String(args[0]).includes("Alice");
          return { id: alice ? 1 : 2, name: alice ? "Alice" : "Bob", times_seen: 1 };
        }
        if (kind === "get") return { n: 1 };
        return [];
      };
      return { get: (...args: any[]) => run("get", args), all: (...args: any[]) => run("all", args) };
    },
  };
  const call = async (name, args) => {
    peak = 0;
    const response = await handleMcp(
      new Request("https://aadhar.sh/serendipity/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      {},
      d,
    );
    assert.equal(response.status, 200);
    return peak;
  };

  assert.equal(await call("shared_events", { a: "Alice", b: "Bob" }), 2, "the two person resolutions should share one D1 latency window");
  assert.equal(await call("co_attendees", { q: "Alice" }), 2, "the co-attendee rows and total should share one D1 latency window");
});

test("both CSS checks go through the one parser, and it still tolerates the right family", async () => {
  // build.ts decides what reaches a visitor; check-page-contracts.ts is a
  // pre-build gate on the same stylesheets. They ran DIFFERENT engines until
  // 2026-08-14 (Lightning CSS and esbuild), which disagree in both directions, so
  // a scaffold could pass the gate and fail the build. One parser, one family.
  for (const file of ["tools/build.ts", "tools/check-page-contracts.ts"]) {
    const src = readFileSync(file, "utf8");
    assert.ok(/from "\.\/lib\/css-parse\.ts"/.test(src), `${file} must import the shared CSS parser`);
    assert.ok(!/from "esbuild"/.test(src), `${file} must not reach for a second CSS engine`);
    assert.ok(!/UNKNOWN_SELECTOR\s*=/.test(src), `${file} re-declares the tolerated warning family instead of importing it`);
  }

  const { parseCss, UNKNOWN_SELECTOR } = await import("../../../tools/lib/css-parse.ts");

  // The family is tolerated AND preserved verbatim, which is the whole bargain.
  const carousel = 'ul::scroll-marker-group{display:flex}li::scroll-marker{content:""}';
  const out = parseCss("probe", carousel, { minify: true });
  assert.match(out, /::scroll-marker-group/, "the tolerated selector must survive");
  assert.match(out, /::scroll-marker/, "the tolerated selector must survive");

  // A warning OUTSIDE the family is still fatal, so tolerance stays narrow.
  assert.throws(
    () => parseCss("probe", "@nonsense (x) { .a { color: red } }"),
    /emitted warnings/,
    "an unknown at-rule must not be swept in with the carousel family",
  );

  // And structurally broken CSS still fails rather than being recovered silently.
  assert.throws(() => parseCss("probe", ".a{color:red}}"), /.*/, "broken CSS must throw");

  assert.ok(
    UNKNOWN_SELECTOR.test("'::scroll-marker' is not recognized as a valid pseudo-element"),
    "the family regex must still match the message Lightning actually emits",
  );
});

// A batch runs through Promise.all, so every message in it starts before any
// of them finishes. The site server learned to cap that in mcp.ts and
// Serendipity never did: until 2026-11-20 one 64 KiB POST there could carry
// about 1,600 pings, or as many D1 queries.
for (const server of ["site", "serendipity"]) {
  test(`${server} MCP answers a 16-message batch and refuses a 17-message one`, async () => {
    const { handleMcp } = await import("../../../serendipity/serendipity.ts");
    const post = (count: number) => {
      const body = Array.from({ length: count }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }));
      const request = new Request("https://aadhar.sh/mcp", { method: "POST", body: JSON.stringify(body) });
      return server === "site" ? handleSiteMcp(request, {}, context()) : handleMcp(request, {}, null);
    };

    const allowed = await post(16);
    assert.equal(allowed.status, 200);
    assert.deepEqual(
      await allowed.json(),
      Array.from({ length: 16 }, (_, id) => ({ jsonrpc: "2.0", id, result: {} })),
    );

    const refused = await post(17);
    assert.equal(refused.status, 413);
    assert.deepEqual(await refused.json(), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Batch too large: 17 messages, limit 16." },
    });
  });
}
