// routes:check:workerd boots the site in bare `workerd serve`, which takes fewer
// config keys than wrangler. Two things keep that arm honest: every key, export
// and binding it cuts is printed by name (so a silently missing binding can't
// pass as agreement), and its declared gaps fail the arm both ways, a new
// failure and a gap that stopped failing.
import { assert, test } from "./contract-shared.ts";
import { forWorkerdServe, servableKeys, sortRows, workerdBin } from "../lib/workerd-serve.ts";

const KEYS = ["name", "main", "exports", "durable_objects", "no_bundle", "assets"];

test("forWorkerdServe keeps serve's keys and names every cut", () => {
  const { config, dropped } = forWorkerdServe(
    {
      name: "aadhar-sh",
      account_id: "abc",
      main: ".build/src/worker/index.ts",
      assets: { directory: ".build/public" },
      exports: { default: { type: "worker" }, Room: { type: "durable-object", storage: "sqlite" } },
      durable_objects: {
        bindings: [
          { name: "COUNTER", class_name: "Counter", script_name: "aadhar-counter" },
          { name: "ROOM", class_name: "Room" },
        ],
      },
    },
    KEYS,
    ".build/.perfbudget/index.js",
  );
  assert.deepEqual(config, {
    name: "aadhar-sh",
    main: ".build/.perfbudget/index.js",
    no_bundle: true,
    assets: { directory: ".build/public" },
    exports: { Room: { type: "durable-object", storage: "sqlite" } },
    durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
  });
  assert.deepEqual(dropped, ["account_id", "exports.default", "durable_objects.COUNTER"]);
});

test("forWorkerdServe cuts nothing from a config serve already takes", () => {
  const { dropped } = forWorkerdServe({ name: "x", main: "a.js" }, KEYS, "b.js");
  assert.deepEqual(dropped, []);
});

test("sortRows splits known gaps, new failures and stale gaps", () => {
  const why = { why: "w", link: "l" };
  const gaps = new Map([
    ["/coffee/pick", why],
    ["/fixed", why],
    ["/removed", why],
  ]);
  const rows = [
    { path: "/", pass: true, flaky: false },
    { path: "/coffee/pick", pass: false, flaky: false },
    { path: "/fixed", pass: true, flaky: false },
    { path: "/broke", pass: false, flaky: false },
    { path: "/wobbly", pass: false, flaky: true },
  ];
  assert.deepEqual(sortRows(rows, gaps), {
    known: ["/coffee/pick"],
    fresh: [{ path: "/broke", pass: false, flaky: false }],
    stale: ["/fixed", "/removed"],
  });
});

test("sortRows passes when every failure is a declared gap", () => {
  const rows = [{ path: "/coffee/pick", pass: false, flaky: false }];
  assert.deepEqual(sortRows(rows, new Map([["/coffee/pick", { why: "w", link: "l" }]])), { known: ["/coffee/pick"], fresh: [], stale: [] });
});

// The key list is read from the pinned binary's own error, so this is the
// check that the error still lists it.
test("servableKeys reads serve's accepted keys from the pinned workerd", () => {
  const keys = servableKeys(workerdBin());
  assert.equal(keys.includes("main"), true);
  assert.equal(keys.includes("assets"), true);
  assert.equal(keys.includes("account_id"), false);
});
