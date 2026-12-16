// The canary tripwire (canary.yml and the four tools/canary-*.ts it runs) is
// an INSTRUMENT: it runs moving targets through gates this repository already
// holds its pins to, and files at most one quiet issue per leg. Every
// assertion here is about the ways an instrument turns into something else.
//
//   1. it never writes a pin, opens a PR, or holds a Cloudflare credential
//   2. the gates are shared with the bumper rather than copied
//   3. every Playwright launch reads the channel from one place
//   4. the legs' reports flow through timbrado's reporter unchanged: the
//      verdict strings, the signature, the browsers leg's tables
//   5. the honest-false detector matches the page's own convention, and the
//      shipped-card scanner finds the cards
//   6. every upstream watch names a thread, RUNS on the pinned bun, and
//      answers a boolean rather than "did not run" (verdict watches too, and
//      a moved one's issue names the memory file that records the decline)
//   7. timbrado itself is pinned to a full commit sha, so the frozen lockfile
//      is the whole guarantee about which reporter runs
//
// The reporter's decision table and the digest parser are timbrado's and are
// asserted in its conformance suite, so nothing here restates them. 5 and 6
// are the ones that could pass while measuring nothing, which is why each
// carries a control that has to come back non-empty.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isTitleFor, marker, plan, render, title } from "timbrado/report";
import { checkWatch, watchRow, watchSignature } from "timbrado/watch";
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { chromeChannel, DEFAULT_CHROME_CHANNEL } from "../lib/browser-channel.ts";
import { DEFAULT_PAIRS, HONEST_FALSE, JXL_2X2, LIVE_PROBES, familyOf, shippedCaps, tablesFor } from "../canary-browsers.ts";
import { BUN_WATCHES, VERDICT_WATCHES, WRANGLER_WATCHES, ensureTimbradoEngine, interpretTemporalProbe, runWatch } from "../lib/upstream-watches.ts";

const LEGS = ["tools/canary-bun.ts", "tools/canary-wrangler.ts", "tools/canary-browsers.ts"];
const strip = (src) =>
  src
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
const PIN_WRITE = /\b(?:writeFile|appendFile|Bun\.write)\w*\([^;]*(?:bun-pin\.json|package\.json)/;

test("no canary leg can write the pin, and none knows the bumper's write flag", async () => {
  for (const file of LEGS) {
    const code = strip(await readFile(new URL(file, ROOT), "utf8"));
    assert.doesNotMatch(code, /writePin|--write/, `${file} reaches for the pin writer`);
    assert.doesNotMatch(code, /package\.json"\)\s*,[^)]*\)\s*(?:;\s*)?$/m, `${file} looks like it writes package.json`);
    // The bun pin lives in config/bun-pin.json now, so a write is any writer
    // naming either file, whatever the call looks like.
    assert.doesNotMatch(code, PIN_WRITE, `${file} looks like it writes the pin`);
  }
  assert.match(`writeFileSync(join(ROOT, "config/bun-pin.json"), next);`, PIN_WRITE, "the pin-write pattern must catch a direct write");
  assert.match(`await Bun.write("package.json", s)`, PIN_WRITE, "the pin-write pattern must catch Bun.write");
  const bumper = await readFile(new URL("tools/bump-bun-pin.ts", ROOT), "utf8");
  assert.match(bumper, /writePin\(/, "the bumper is the one writer, which is what makes the assertion above mean something");
});

test("canary.yml holds no Cloudflare credential, writes only issues, and installs bun once through setup-bun", async () => {
  const yml = await readFile(new URL(".github/workflows/canary.yml", ROOT), "utf8");
  assert.doesNotMatch(yml, /CLOUDFLARE|secrets\./, "a tripwire that can reach Cloudflare is a fifth deploy path");
  assert.doesNotMatch(yml, /pull-requests:\s*write|contents:\s*write/, "the tripwire opens no PR and pushes no branch");
  assert.match(yml, /issues:\s*write/, "it has to be able to file the one issue per leg");
  const jobs = [...yml.matchAll(/^  (\w+):\n    name:/gm)].map((m) => m[1]);
  assert.deepEqual(jobs, ["bun", "wrangler", "browsers"], "three legs, named for what they run");
  assert.equal((yml.match(/uses: \.\/\.github\/actions\/setup-bun/g) ?? []).length, 3, "each leg installs the PINNED bun through the shared action, once");
  assert.doesNotMatch(yml, /oven-sh\/setup-bun|bun-version:|releases\/download\/canary/, "the canary binary is fetched by the script, never by the workflow");
  assert.equal((yml.match(/bun run timbrado report --target (\w+)/g) ?? []).length, 3, "every leg reports through timbrado's reporter");
  for (const leg of jobs)
    assert.match(
      yml,
      new RegExp(`timbrado report --target ${leg} .*--reproduce "bun run canary:${leg}"`),
      `${leg} reports under its own name and says how to reproduce`,
    );
  assert.doesNotMatch(yml, /canary:report|canary-report/, "the site's own reporter is gone");
});

test("the bumper and the canary share the gates rather than each carrying a copy", async () => {
  const lib = await readFile(new URL("tools/lib/bun-gates.ts", ROOT), "utf8");
  for (const fn of ["byteIdenticalBuildGate", "lockfileFormatGate", "lockfileReadGate", "zstdGate", "contractSuiteGate", "hashTree"]) {
    assert.match(lib, new RegExp(`export function ${fn}\\(`), `lib/bun-gates.ts must export ${fn}`);
  }
  for (const file of ["tools/bump-bun-pin.ts", "tools/canary-bun.ts"]) {
    const code = strip(await readFile(new URL(file, ROOT), "utf8"));
    assert.match(code, /from "\.\/lib\/bun-gates\.ts"/, `${file} must import the shared gates`);
    assert.doesNotMatch(
      code,
      /function hashTree|renameSync\(BUILD|\.build\.pinned-baseline"\)/,
      `${file} re-implements the build comparison instead of calling byteIdenticalBuildGate`,
    );
  }
});

test("every Playwright launch in tools reads its channel from browser-channel.ts", async () => {
  const dir = fileURLToPath(new URL("tools/", ROOT));
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      if (e.name === "node_modules" || e.name === "zenc" || e.name === "libavif" || e.name === ".venv") return [];
      const p = `${d}${e.name}`;
      return e.isDirectory() ? walk(`${p}/`) : /\.(ts|mjs)$/.test(e.name) ? [p] : [];
    });
  const launchers: any[] = [];
  for (const file of walk(dir)) {
    const src = await readFile(file, "utf8");
    if (!/from "playwright-core"/.test(src)) continue;
    const rel = file.slice(dir.length);
    if (rel === "canary-browsers.ts") continue; // it launches every engine by name; the channel IS its input
    assert.doesNotMatch(src, /channel:\s*"chrome/, `tools/${rel} hardcodes a Chrome channel; use chromeChannel()`);
    if (/chromium\.launch\(/.test(src)) {
      // diffChannel() is the same variable with the headless shell as its default, for checks that diff two builds.
      assert.match(src, /channel: (chromeChannel|diffChannel)\(\)/, `tools/${rel} launches Chromium without chromeChannel() or diffChannel()`);
      launchers.push(rel);
    }
  }
  assert.ok(launchers.length >= 5, `only ${launchers.length} launch sites found; the scanner has stopped matching (there were 6 on 2026-10-04)`);
});

test("chromeChannel() reads CHROME_CHANNEL and defaults to stable Chrome", () => {
  assert.equal(chromeChannel({}), DEFAULT_CHROME_CHANNEL);
  assert.equal(chromeChannel({ CHROME_CHANNEL: "" }), "chrome");
  assert.equal(chromeChannel({ CHROME_CHANNEL: "  " }), "chrome");
  assert.equal(chromeChannel({ CHROME_CHANNEL: "chrome-canary" }), "chrome-canary");
  assert.equal(chromeChannel({ CHROME_CHANNEL: " chrome-beta " }), "chrome-beta");
});

test("the legs' reports flow through timbrado's reporter: leg-shaped JSON, the verdict strings, the browsers tables", () => {
  // A leg writes `leg`; the workflow passes `--target <leg>`, and the reporter
  // reads `target`. The join is one word, so it is pinned here.
  const asTimbrado = (report, target) => ({ ...report, target });
  const red = asTimbrado(
    {
      leg: "bun",
      verdict: "red",
      signature: "red:zstd honours `dictionary`",
      subject: { revision: "1.4.3-canary.1+b820c70d6" },
      gates: [{ name: "zstd honours `dictionary`", ok: false, detail: "73 none / 73 good | 73 wrong" }],
    },
    "bun",
  );
  assert.deepEqual(plan(red, null), { kind: "create" });
  const body = render(red, undefined, "bun run canary:bun");
  assert.ok(body.includes(marker("bun", red.signature)), "the rendered body carries the marker the next night dedupes on");
  assert.ok(body.includes("73 none / 73 good \\| 73 wrong"), "a pipe in a detail survives the table");
  assert.ok(body.includes("Reproduce with `bun run canary:bun`"));
  assert.deepEqual(plan(red, { number: 7, text: body }), { kind: "none" }, "the same signature already on the issue stays quiet");
  assert.equal(title("bun", "2026-10-09"), "timbrado: bun (2026-10-09)", "a filed issue carries the day it was filed");
  // #1245 and #816 were filed undated and are still open: the reporter has to
  // keep finding them, or the next red night files a dated twin beside each.
  assert.ok(isTitleFor("timbrado: bun", "bun") && isTitleFor("timbrado: browsers", "browsers"), "an undated issue is still the open one");
  assert.ok(!isTitleFor("timbrado: bun-pin (2026-10-09)", "bun"), "the bun leg never claims the bun-pin issue");

  const tables = tablesFor(
    [
      { name: "chrome", version: "153.0.8010.37", probes: 87, true: 64 },
      { name: "chrome-canary", version: "155.0.8057.0", probes: 87, true: 66 },
    ],
    [
      { cap: "live:jxl-decode", stable: false, prerelease: true, pair: "chrome:chrome-canary" },
      { cap: "margin-trim", stable: true, prerelease: false, pair: "chrome:chrome-canary" },
    ],
    [{ cap: "popover", trueIn: ["chromium"] }],
  );
  const browsers = render(
    asTimbrado({ leg: "browsers", verdict: "changed", signature: "changed:x", subject: { page: "/src/pages/garage/horizon.html" }, tables }, "browsers"),
    undefined,
  );
  assert.ok(browsers.includes("| chrome-canary | 155.0.8057.0 | 66 / 87 |"), "the engine table");
  assert.ok(browsers.includes("| `live:jxl-decode` | chrome:chrome-canary | false | true |"), "a flip");
  assert.ok(browsers.includes("| `margin-trim` | chrome:chrome-canary | true | false (gone) |"), "a regression is marked gone");
  assert.ok(browsers.includes("| `popover` | chromium |"), "the two-engine bar");
  assert.ok(!browsers.includes("[object Object]"), "no structured field leaks through the subject list");
});

test("the honest-false detector matches the page's own convention, and finds the shipped cards", async () => {
  const html = await readFile(new URL("src/pages/garage/horizon.html", ROOT), "utf8");
  const probes = [...html.matchAll(/^\s*"([a-z0-9-]+)": function \(\) \{ return \(false\); \},?$/gm)].map((m) => m[1]);
  assert.ok(
    probes.length >= 5,
    `only ${probes.length} one-line honest-false probes found in horizon.html; the page's convention moved or the scanner stopped matching`,
  );
  for (const cap of probes) assert.ok(HONEST_FALSE.test(`function () { return (false); }`), `${cap}'s probe shape is not detected`);
  assert.ok(HONEST_FALSE.test("function () { return false }"), "the bare form counts too");
  assert.ok(!HONEST_FALSE.test('function () { return CSS.supports("color: AccentColor"); }'), "a real probe is not honest-false");
  assert.ok(!HONEST_FALSE.test("function () { if (x) return false; return true; }"), "a probe that CAN return true is not honest-false");

  const shipped = shippedCaps(html);
  assert.ok(shipped.length >= 5, `only ${shipped.length} shipped cards found; the card markup moved`);
  assert.ok(shipped.includes("text-box-trim"), "text-box-trim is shipped on the site and must be found");
  assert.ok(!shipped.includes("interestfor"), "interestfor is a demo card and must not read as shipped");

  assert.equal(familyOf("chrome-beta"), "chromium");
  assert.equal(familyOf("msedge-dev"), "chromium");
  assert.equal(familyOf("chrome-canary"), "chromium");
  assert.equal(familyOf("firefox"), "firefox");
  assert.equal(familyOf("webkit"), "webkit");
});

// The first runWatch below may pay a cold cargo build of timbrado's engine,
// which bun's suite-wide 30s clock cannot hold: on a CI runner it is a
// toolchain install, an index sync and a 16.61s compile on 4 contended vCPUs,
// and it timed out there (run 36294774979). CI builds the engine in its own
// step first; this budget is for a fresh local checkout, where the build is
// 11.5s cold on 14 cores. Node honours the option too, and runs unclocked.
// A before() hook can't hold the build instead: bun ignores a node:test hook's
// own timeout and clocks it at the suite's 30s (measured 2026-11-18, bun
// 1.4.4-canary.1).
// oxlint-disable-next-line no-restricted-syntax
test("every upstream watch names a thread, and every bun watch RUNS on the pinned bun and answers a boolean", { timeout: 180_000 }, () => {
  const names = new Set();
  for (const w of [...BUN_WATCHES, ...VERDICT_WATCHES, ...WRANGLER_WATCHES]) {
    const problems = checkWatch({ script: "x", ...w });
    assert.deepEqual(problems, [], `${w.name}: ${problems.join("; ")}`);
    assert.ok(!names.has(w.name), `${w.name} is declared twice`);
    names.add(w.name);
  }
  assert.ok(BUN_WATCHES.length >= 5, `only ${BUN_WATCHES.length} bun watches; the list collapsed`);
  // The control: each probe has to RUN, here, under the pinned bun. The suite
  // also runs under node (test:node), where `process.execPath` is node, so the
  // bun on PATH is the runtime then; CI's setup-bun puts the pin there. A
  // watch that reads `null` is decoration, whichever way the fix goes.
  const bun = process.versions.bun ? process.execPath : "bun";
  for (const w of [...BUN_WATCHES, ...VERDICT_WATCHES]) {
    assert.equal(w.runtime, "bun", `${w.name} must name its runtime for timbrado's runner`);
    const r = runWatch(bun, w);
    assert.ok(r.landed === true || r.landed === false, `${w.name} did not run under the pinned bun: ${r.detail}`);
    assert.ok(r.detail.length > 0, `${w.name} answered with no detail`);
  }
});

test("a verdict watch that moves files an issue naming the memory file to re-measure", () => {
  // The leg hands timbrado rows of name, issue and landed and nothing else, so
  // the memory file reaches the issue only inside `landed`, and only because
  // the reporter prints `landed means` for a moved row.
  assert.ok(VERDICT_WATCHES.length >= 3, `only ${VERDICT_WATCHES.length} verdict watches; the list collapsed`);
  for (const w of VERDICT_WATCHES) {
    assert.match(w.memory, /^[a-z0-9-]+\.md$/, `${w.name} names its memory file as ${JSON.stringify(w.memory)}`);
    const report = (pinned, candidate) => {
      const row = watchRow(w, { landed: pinned, detail: "pin" }, { landed: candidate, detail: "canary" });
      return render({ target: "bun", verdict: "changed", subject: {}, signature: `changed:${watchSignature(row)}`, watches: [row] });
    };
    assert.ok(report(false, true).includes(`\`${w.name}\` landed means: `), `${w.name} moved and the issue does not say what that means`);
    assert.ok(report(false, true).includes(w.memory), `${w.name} moved and the issue does not name ${w.memory}`);
    assert.ok(!report(false, false).includes("landed means"), `${w.name} did not move and the issue still explains it`);
  }
});

test("every wrangler watch has a runner in the wrangler leg, which otherwise skips it without a word", async () => {
  // canary-wrangler.ts looks each watch up by name and `continue`s past a
  // miss, so a watch declared without a runner is a row that never appears.
  const leg = await readFile(new URL("tools/canary-wrangler.ts", ROOT), "utf8");
  for (const w of WRANGLER_WATCHES) assert.ok(leg.includes(`"${w.name}": (tree`), `${w.name} has no runner in canary-wrangler.ts`);
});

test("the Temporal watch reads a Temporal with a broken clock as NOT landed", () => {
  // The control is the #6907 build: Temporal present, Temporal.Now at epoch 0.
  // Reading that as landed would announce the one build the watch exists for.
  assert.equal(interpretTemporalProbe('{"present":true,"skewMs":-1790000000000,"date":"2026-06-01"}').landed, false);
  assert.equal(interpretTemporalProbe('{"present":true,"skewMs":3,"date":"2026-06-01"}').landed, true);
  assert.equal(interpretTemporalProbe('{"present":false,"skewMs":null,"date":"2026-06-01"}').landed, false);
  assert.equal(interpretTemporalProbe('{"present":true,"skewMs":null}').landed, false, "a Temporal.Now that throws is not landed");
  assert.equal(interpretTemporalProbe("not json").landed, null, "a probe that never ran is neither answer");
});

test("timbrado is pinned to a full commit sha, so the frozen lockfile is the whole guarantee about which reporter runs", async () => {
  const pkg = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));
  const spec = pkg.devDependencies?.timbrado ?? "";
  assert.match(spec, /^github:oddharsh\/timbrado#[0-9a-f]{40}$/, `timbrado is ${JSON.stringify(spec)}; a branch or a short sha floats`);
  const lock = await readFile(new URL("bun.lock", ROOT), "utf8");
  assert.ok(lock.includes(`timbrado@github:oddharsh/timbrado#${spec.slice(-40, -33)}`), "bun.lock records the same commit");
});

test("a missing Rust engine is an instrument failure, never eight watch rows reading null", async () => {
  // timbrado 0.2.0 answers a missing engine as `landed: null`, and null never
  // moves a verdict, so the bare re-export would let the bun leg print GREEN
  // over unmeasured rows. The list module has to export its OWN runWatch,
  // behind a guard that throws, and the leg has to ask for the engine before
  // it spends minutes downloading and building a canary.
  const lib = strip(await readFile(new URL("tools/lib/upstream-watches.ts", ROOT), "utf8"));
  assert.doesNotMatch(
    lib,
    /export \{[^}]*\brunWatch\b[^}]*\} from "timbrado\/watch"/,
    "runWatch is re-exported bare from timbrado; a missing engine would read null",
  );
  assert.match(lib, /export function runWatch\([^)]*\)[^{]*\{\s*ensureTimbradoEngine\(\);/, "the exported runWatch builds the engine before it measures");
  const leg = strip(await readFile(new URL("tools/canary-bun.ts", ROOT), "utf8"));
  const ensureAt = leg.indexOf("ensureTimbradoEngine();");
  assert.ok(ensureAt > 0, "canary-bun.ts never asks for the engine");
  assert.ok(
    ensureAt < leg.indexOf('"download failed"'),
    "the engine is asked for AFTER the canary download; a runner without cargo pays for the download first",
  );
  assert.ok(ensureAt < leg.indexOf("[...BUN_WATCHES, ...VERDICT_WATCHES]"), "the engine is asked for after the watch loop it exists for");
  assert.match(
    leg.slice(ensureAt, ensureAt + 400),
    /emit\("instrument", bare, [^)]*engine[^)]*\);\s*process\.exit\(2\);/,
    "an engine that cannot be built is exit 2, the instrument, so the reporter files nothing",
  );

  // The BUMPER runs the same suite gate, and it did not ask. So the suite's
  // first watch paid for a cold cargo build under bun's clock, bun test killed
  // cargo at 5010ms, and the pin sat still for eleven nights while bun-pin.yml
  // read the failed gate as green (2026-09-15 to 09-26).
  const bumper = strip(await readFile(new URL("tools/bump-bun-pin.ts", ROOT), "utf8"));
  const askAt = bumper.indexOf("ensureTimbradoEngine();");
  assert.ok(askAt > 0, "bump-bun-pin.ts never asks for the engine, so the suite gate builds it on the candidate's clock");
  assert.ok(askAt < bumper.indexOf("downloadBun("), "the bumper asks for the engine after the download; a runner without cargo pays for it first");
  assert.ok(askAt < bumper.indexOf("contractSuiteGate(candidate"), "the bumper asks for the engine after the suite that needs it");
  assert.ok(askAt > bumper.indexOf("is not proposable yet"), "the bumper builds the engine before gates 1 and 2, so every quiet night pays a cargo build");
  assert.match(
    bumper.slice(askAt, askAt + 400),
    /process\.exit\(2\);/,
    "an engine the bumper cannot build is exit 2, which bun-pin.yml reds, never a failed gate it reads as green",
  );

  // CI is the third caller of the same suite, and it did not ask either: the
  // cold build ran inside one test's 30s and killed cargo in the bun legs of
  // runs 36294774979 and 36285475911.
  const ci = await readFile(new URL(".github/workflows/ci.yml", ROOT), "utf8");
  const buildAt = ci.indexOf("ensureTimbradoEngine()");
  assert.ok(buildAt > 0, "CI never builds timbrado's engine, so the suite builds it on one test's clock");
  assert.ok(buildAt < ci.indexOf("Run the contract suite"), "CI builds the engine after the suite that needs it");

  // Behavioural: point TIMBRADO_BIN (timbrado's own override, read on every
  // call) at an engine that does not exist. The guard and the wrapped runWatch
  // both have to THROW; a `{ landed: null }` return here is the exact failure.
  const had = process.env.TIMBRADO_BIN;
  process.env.TIMBRADO_BIN = "/definitely/not/a/timbrado/engine";
  try {
    assert.throws(() => ensureTimbradoEngine(), /TIMBRADO_BIN/, "a named engine that is missing must throw by name");
    assert.throws(() => runWatch("bun", BUN_WATCHES[0]), /TIMBRADO_BIN/, "runWatch must not degrade to null when the engine is missing");
  } finally {
    if (had === undefined) delete process.env.TIMBRADO_BIN;
    else process.env.TIMBRADO_BIN = had;
  }
  // The control: with nothing named, the guard returns an engine that exists
  // and is executable, which is what the "every bun watch RUNS" test above
  // rests on without saying so.
  const engine = ensureTimbradoEngine();
  const probe = spawnSync(engine, ["--version"], { encoding: "utf8" });
  assert.match(probe.stdout, /^timbrado \d+\.\d+\.\d+/, `${engine} --version answered ${JSON.stringify(probe.stdout)}`);
});

test("the JXL fixture is a real codestream and the live probes are named where the reporter can find them", () => {
  const bytes = Buffer.from(JXL_2X2, "base64");
  assert.deepEqual([bytes[0], bytes[1]], [0xff, 0x0a], "a bare JPEG XL codestream starts ff 0a");
  assert.ok(bytes.length > 100 && bytes.length < 400, `a 2x2 lossless JXL is a couple of hundred bytes, got ${bytes.length}`);
  assert.deepEqual([...LIVE_PROBES], ["live:jxl-decode", "live:dictionary-transport"]);
  const src = readdirSync(fileURLToPath(new URL("tools/", ROOT))).includes("canary-browsers.ts");
  assert.ok(src);
});

test("every name in the browsers leg's default pairs is an installation target the pinned playwright accepts", () => {
  // The installer's target list is narrower than its launch channels and it
  // moves: `chromium-tip-of-tree` and `firefox-beta` were valid when the leg
  // was written and refused by playwright-core 1.63, which killed the first
  // scheduled run at the install step. `--dry-run` answers without a download.
  const names = [...new Set(DEFAULT_PAIRS.split(",").flatMap((p) => p.split(":")))];
  assert.ok(names.length >= 4, "the default pairs collapsed");
  for (const name of names) {
    // The workflow runs the installer under bun since 2026-09-16 (canary.yml,
    // the browsers job, which sets up no node at all now); this mirrors it.
    const runtime = process.versions.bun ? process.execPath : "bun";
    const run = spawnSync(runtime, ["node_modules/playwright-core/cli.js", "install", "--dry-run", name], {
      cwd: fileURLToPath(ROOT),
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.doesNotMatch(`${run.stdout}${run.stderr}`, /Invalid installation targets/, `${name} is not an installation target of the pinned playwright-core`);
  }
  // The image ships only the bundled engines, so every branded channel a pair
  // launches has to be on the workflow's install line too. Pairing chrome-beta
  // with `chrome` instead of the bundled chromium (#816) added one.
  const yml = readFileSync(fileURLToPath(new URL(".github/workflows/canary.yml", ROOT)), "utf8");
  const installed = yml.match(/playwright-core\/cli\.js install ([\w\s-]+?) \|\|/)?.[1]?.split(/\s+/) ?? [];
  assert.ok(installed.length, "canary.yml's browsers leg no longer installs channels where this test looks");
  for (const name of names.filter((n) => !["chromium", "firefox", "webkit"].includes(n))) {
    assert.ok(installed.includes(name), `${name} is in DEFAULT_PAIRS but canary.yml never installs it, so the leg dies at launch`);
  }
});
