import { runInNewContext } from "node:vm";
import { ROOT, assert, readFileSync, test } from "./contract-shared.ts";
import { browserJavaScript } from "../lib/browser-source.ts";

const nav = readFileSync(new URL("src/client/nav.ts", ROOT), "utf8");
const script = browserJavaScript(nav.slice(nav.indexOf("function deliveryView()"), nav.indexOf("// platform-aware shortcut label")), "nav.ts");
test("a discarded prerender never advances depth, activation reports a single paint relative to activation", () => {
  const events = new EventTarget();
  const calls: any[] = [];
  let stored = "1000|2|1";
  class PerformanceNavigationTiming {
    serverTiming = [{ name: "delivery", description: "/|/garage|prerender|family|offer|dcz|dev|both" }];
    type = "navigate";
    activationStart = 500;
    deliveryType = "navigational-prefetch";
    encodedBodySize = 30;
    decodedBodySize = 300;
    responseStart = 13;
    responseEnd = 18;
  }
  const entry = new PerformanceNavigationTiming();
  let timer = () => {};
  runInNewContext(script, {
    D: { prerendering: true, referrer: "https://aadhar.sh/", addEventListener: events.addEventListener.bind(events) },
    W: events,
    location: { origin: "https://aadhar.sh" },
    Date: { now: () => 2000 },
    navigator: {},
    PerformanceNavigationTiming,
    sessionStorage: {
      getItem: () => stored,
      setItem: (_, v) => {
        stored = v;
      },
    },
    performance: { getEntriesByType: () => [entry], getEntriesByName: () => [{ startTime: 520 }] },
    setTimeout: (fn) => {
      timer = fn;
    },
    fetch: async (_, opts) => {
      calls.push(JSON.parse(opts.body));
    },
  });
  assert.equal(stored, "1000|2|1");
  assert.equal(calls.length, 0);
  events.dispatchEvent(new Event("prerenderingchange"));
  assert.equal(stored, "2000|3|2");
  events.dispatchEvent(new Event("pagehide"));
  timer();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].values, [3, 30, 300, 5, 13, 20]);
  assert.equal(calls[0].view, "navigate|prerender|unknown|yes");
});
