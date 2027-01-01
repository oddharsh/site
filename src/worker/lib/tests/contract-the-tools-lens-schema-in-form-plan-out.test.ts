import { browserJavaScript } from "../../../../tools/lib/browser-source.ts";
// ── the Tools lens: schema in, form plan out ────────────────────────────────
import { assert, readFileSync, test } from "../../../../tools/tests/contract-shared.ts";
import { LensTools } from "../../../client/lens-tools.ts";

// Only the DOM builders touch `document`, and they are never reached at module
// scope, so the ES module imports directly here.
const loadLensTools = () => LensTools as Record<string, any>;

// A server that answers 401 did answer: it has an MCP door that wants sign-in.
// The target is this origin because lib/outbound.ts sends only aadhar.sh
// through SELF_FETCH; any other host would go to the network.
// The worker used to drop `gated` from the payload, so the pane told the reader
// the probe "never reached a server".
test("a 401 MCP door reaches the Tools pane as locked, a transport failure as unreadable", async () => {
  const { handleLensTools } = await import("../../lens-tools.ts");
  const probe = async (answer) => (await handleLensTools(new Request("https://aadhar.sh/lens/tools?url=https://aadhar.sh"), { SELF_FETCH: answer })).json();
  const locked = await probe(async () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="x"' } }));
  const broken = await probe(async () => {
    throw new TypeError("network down");
  });
  assert.deepEqual([locked.unreadable, locked.gated], [true, true]);
  assert.deepEqual([broken.unreadable, broken.gated], [true, false]);

  const { _intro } = loadLensTools();
  assert.match(_intro(locked), /lx-badge warn">locked</);
  assert.match(_intro(locked), /The origin answered and asked for credentials/);
  assert.doesNotMatch(_intro(locked), /never reached a server/);
  assert.match(_intro(broken), /never reached a server/);
});

test("the Tools planner keeps an enum's ORIGINAL type, so a numeric enum stays numeric", () => {
  const { _plan } = loadLensTools();
  // The site's own image_transform ships exactly this.
  const plan = _plan({ type: "object", properties: { rotate: { type: "integer", enum: [0, 90, 180, 270] } } });
  const field = plan.fields[0];
  assert.equal(field.kind, "select");
  assert.deepEqual(
    field.options.map((o) => o.value),
    [0, 90, 180, 270],
  );
  assert.equal(typeof field.options[1].value, "number", 'a select that hands back "90" has misdescribed the call it is previewing');
});

test("every shape a control cannot carry degrades to JSON and names the reason", () => {
  const { _plan } = loadLensTools();
  const plan = _plan({
    type: "object",
    properties: {
      // anyOf is not hypothetical: mcp.deepwiki.com's ask_question.repoName is one.
      either: { anyOf: [{ type: "string" }, { items: { type: "string" }, type: "array" }] },
      linked: { $ref: "#/definitions/Thing" },
      loose: { type: "object" },
      tuple: { type: "array", items: [{ type: "string" }] },
      mystery: { description: "no type at all" },
      both: { type: ["string", "number"] },
    },
  });
  for (const field of plan.fields) {
    assert.equal(field.kind, "json", `${field.name} must degrade rather than be guessed at`);
    assert.ok(field.why && field.why.length, `${field.name} must say why`);
  }
  assert.match(plan.fields[0].why, /anyOf/);
  assert.match(plan.fields[5].why, /union/);
});

test("the Tools planner bounds recursion and reports the boundary", () => {
  const { _plan } = loadLensTools();
  const leaf = { type: "object", properties: { e: { type: "string" } } };
  const deep = {
    type: "object",
    properties: {
      a: {
        type: "object",
        properties: {
          b: {
            type: "object",
            properties: {
              c: { type: "object", properties: { d: leaf } },
            },
          },
        },
      },
    },
  };
  let field = _plan(deep).fields[0],
    depth = 0;
  while (field && field.kind === "group") {
    depth += 1;
    field = field.fields[0];
  }
  assert.ok(depth <= 3, `stopped nesting at ${depth}`);
  assert.equal(field.kind, "json");
  assert.match(field.why, /nesting deeper/);
});

test("a tool with no arguments says so instead of rendering an empty form", () => {
  const { _plan } = loadLensTools();
  assert.match(_plan({ type: "object" }).notes[0], /no arguments/);
  assert.match(_plan(undefined).notes[0], /no inputSchema/);
  assert.ok(_plan({ type: "object", additionalProperties: true, properties: { a: { type: "string" } } }).notes.some((n) => /additionalProperties/.test(n)));
});

test("a blank optional is omitted from the frame, never sent as an empty string", () => {
  const { _frame, _validate, _plan } = loadLensTools();
  const frame = _frame("search_site", { q: "photos", limit: undefined, note: "" });
  assert.deepEqual(frame.params.arguments, { q: "photos" });
  assert.equal(frame.method, "tools/call");
  assert.equal(frame.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  const plan = _plan({ type: "object", properties: { q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["q"] });
  assert.deepEqual(_validate(plan, { limit: 99 }), [
    { at: "q", why: "required" },
    { at: "limit", why: "above maximum 50" },
  ]);
});

test("a tool with no schema says why its raw arguments can't be sent", () => {
  const { _frame, _validate, _plan } = loadLensTools();
  const plan = _plan(undefined);
  assert.equal(plan.freeform, true);
  const unread = { __parseError: "Unexpected end of JSON input" };
  assert.deepEqual(_validate(plan, unread), [{ at: "arguments", why: "invalid JSON: Unexpected end of JSON input" }]);
  assert.equal(_frame("t", unread).params.arguments, undefined);
  assert.deepEqual(_validate(plan, 5), [{ at: "arguments", why: "must be a JSON object" }]);
  assert.deepEqual(_validate(plan, { q: 1 }), []);
  assert.deepEqual(_validate(plan, undefined), [], "an empty box sends no arguments, which is a legal call");
});

test("the Tools pane builds foreign strings as NODES, never as markup", () => {
  // Tool names, descriptions and enum labels all come from a stranger's server.
  // This test makes the nodes-only rule checkable, because the failure is a
  // stored XSS and the diff that introduces it looks like ordinary convenience.
  const src = browserJavaScript(readFileSync("./src/client/lens-tools.ts", "utf8"), "client.ts");
  // Anchored: a renamed buildField would otherwise leave a one-character slice
  // with no innerHTML in it.
  const start = src.indexOf("function buildField");
  assert.ok(start >= 0, "lens-tools.js lost buildField; point this test at the form builders");
  const forms = src.slice(start);
  assert.ok(!/\.innerHTML\s*=/.test(forms), "the form builders must not assign innerHTML");
  assert.match(
    src,
    /import \{[^}]*\bmk\b[^}]*\} from "\.\/lens-kit\.js"/,
    "the builders create nodes with the kit's mk(), whose own test is in contract-the-markdown-lens-replays-what-agents-send",
  );
});

test("the Tools lens reads a catalogue and has NO path to calling a tool", () => {
  // The whole safety argument: /lens must never become a public button that
  // fires strangers' tools from this account's IP and under AadharshBot's
  // signature. Same shape as lens-wire's single-params.get assertion.
  const client = readFileSync("./src/client/lens-tools.ts", "utf8");
  const fetches = client.match(/fetch\(/g) || [];
  assert.equal(fetches.length, 1, "the pane makes exactly one request, to our own route");
  assert.ok(client.includes('fetch("/lens/tools?url="'), "and that request is /lens/tools");

  const worker = readFileSync("./src/worker/lens-tools.ts", "utf8");
  assert.ok(worker.includes("foreignMcpTools"), "the route reaches the network only through lib/doors.js");
  assert.ok(!/["'`]tools\/call["'`]/.test(worker), "the route must never name tools/call");
  assert.ok(!/\bfetch\(/.test(worker), "the route adds no new way out to the network");
});

test("foreignMcpTools carries schemas ONLY when asked, and drops one it cannot bound", async () => {
  const { DOOR_LIMITS } = await import("../doors.ts");
  const doors = readFileSync("./src/worker/lib/doors.ts", "utf8");
  assert.ok(DOOR_LIMITS.schemaBytes > 0, "a foreign schema is bounded like every other foreign string");
  // Truncating JSON is not an option: half a schema is not a schema, and a form
  // built from one silently describes the wrong contract. So the cap drops the
  // schema whole and flags it, and the pane says "too large to carry" rather
  // than the opposite claim, "takes no arguments".
  assert.ok(/oversize/.test(doors), "an over-cap schema is reported rather than silently absent");
  assert.ok(/if \(!opts\.schemas\) return row;/.test(doors), "the three prose callers keep the catalogue they already had");
});
