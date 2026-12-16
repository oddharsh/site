# Dependency doctor

`vitest doctor` reruns a suite under alternative configs, one change at a time,
and reports each against the current config. This file runs the same procedure
by hand on the libraries the site depends on, one dependency per section.

## Method

Each sweep holds the shipped config fixed and flips one knob per candidate, so
any delta belongs to that knob alone. Four parts, every time:

- **Metric**: what the knob is supposed to move, measured where it lands (Brotli
  bytes for anything served, wall time for anything a person waits on).
- **Control**: the baseline runs twice. The gap between those two runs is the
  noise floor, and a delta inside it is "no measurable change."
- **Oracle**: a check that the candidate's output is still correct, run on every
  candidate. A faster or smaller config that fails it is reported as broken.
- **Interleaving**: rounds rotate the candidate order after one untimed warmup,
  so drift (thermal, a sibling session's build) spreads across all candidates.

Two limits of single-knob ablation: knobs interact, so the deltas don't sum, and
the sweep says nothing about combinations nobody listed.

## Inventory

| dependency | what the site uses it for | knobs | swept | status |
|---|---|---|---|---|
| bun test | the contract suite | `--parallel`, `--isolate`, `--timings`, `--concurrent` | 2026-12-01, [TOOLCHAIN-DECISIONS](../TOOLCHAIN-DECISIONS.md) `test-parallel` | done; it's the closest thing here to vitest doctor already |
| bun install | node_modules | `linker`, `globalStore`, `--backend` | 2026-12-07, below | done; the shipped config is the best row |
| bun lint, check, fmt | gates | | under 1 s each (2026-10-19) | skip: nothing to buy back |
| Bun brotli and zstd | page and shell twins, 600 ms of a 2.95 s build | quality, level, window | brotli noise floor, zstd level headroom (memory notes) | done |
| oxc-minify | fallback minifier for 27 client scripts, every inline `<script>` | compress, mangle, codegen | treeshake knobs 2026-09-15; the rest 2026-12-07, below | done |
| spokeshave | per-file minifier picks that production replays | pipeline set | 2026-12-07 dialect census | done |
| lightningcss | every stylesheet and inline `<style>` | `targets`, `drafts`, `include` | 2026-12-07, below | done; a bespoke tightening pass runs after it |
| playwright-core | 16 browser checks | channel, headless mode, launch args | 2026-12-07, below | measured; the shell is 34% faster but renders other pixels |
| wrangler, cf, miniflare | dev, deploy, route oracle | | node-pinned for correctness | skip until the socket fault moves |
| acorn, sourcemap-codec, timbrado, everystate, av2-tone | parse gate, Worker bundle maps, pin tooling, models, AV2 garage | | | skip: no knob on a hot path |

## oxc-minify, 2026-12-07

Run on `4fc4fa6e`, oxc-minify 0.161.0, the pinned bun, 14-core laptop, 15 to
25 rounds. Inputs are the 27 client scripts' readable twins (645,029 B of
source); the harness is [dependency-doctor/oxc.ts](dependency-doctor/oxc.ts).

| candidate | Brotli B | Δ Brotli | Δ raw | time |
|---|---:|---:|---:|---|
| baseline | 96,734 | 0 | 0 | 12 ms (11 to 20) |
| baseline (repeat) | 96,734 | 0 | 0 | 12 ms (11 to 24) |
| `mangle: false` | 106,217 | +9,483 | +44,722 | no change |
| `removeWhitespace: false` | 103,487 | +6,753 | +60,795 | no change |
| `compress: false` | 97,950 | +1,216 | +11,861 | 6 ms, half |
| `compress.joinVars: false` | 97,015 | +281 | +2,650 | no change |
| `compress.sequences: false` | 96,826 | +92 | +3,136 | no change |
| `compress.unused: false` | 96,805 | +71 | +202 | no change |
| `compress.target: es2020` | 96,741 | +7 | +44 | no change |
| `compress.dropConsole: true` | 96,734 | 0 | 0 | no change |
| `compress.maxIterations: 1` | 96,729 | -5 | +9 | no change |
| `mangle.toplevel: true` | 96,507 | -227 | -1,096 | no change; unsafe for classic scripts |

Bytes are deterministic: the two baseline runs and two separate sessions read
the same 96,734. Time is noisy, and only `compress: false` clears the control.

What each knob taught:

- **Brotli discounts each pass differently.** It erases 89% of what whitespace
  removal saves (60,795 raw to 6,753 on the wire) and 90% of compress's, but
  only 79% of mangling's. My guess at why: Brotli back-references a repeated
  long name cheaply, but each distinct name still costs its letters once, and
  mangling shortens every one of them. Raw-byte deltas overstate
  every pass, so judge minifier knobs on Brotli.
- **Compress is 1.3% of the wire for half the minify time.** The 4 named
  compress booleans sum to 451 B, and turning compress off costs 1,216 B; the
  other 765 B come from passes no single flag controls, which is the
  non-additivity limit above.
- **The config is already at its fixed point.** One compress iteration is 5 B
  smaller than the default loop, inside the 3 to 6 B swing a small edit gives
  Brotli q11. Targeting es2020 costs 7 B, so the source holds almost nothing
  esnext can shorten. `dropConsole` moves 0 B because no `console` call ships.
- **Nothing to change in the options.** Every flip either loses bytes or is
  unsafe. Production replays spokeshave picks for most files, so these bytes
  bound the fallback path and inline scripts.

### Finding: 10 module-loaded files are registered as classic scripts

The reparse oracle failed on 9 files on its first run. Each is reached through
`import()` or `from` (so the browser runs it as a strict ES module), and each
carries `export` or `import`, yet `tools/lib/client-assets.ts` registers it as
`kind: "script"`: hoist, webmcp, lens-webmcp, nav-run, nav-tray, nav-pipes,
nav-tips, tooltip and infotip. lens.js makes 10, loaded by `import()` with no
ESM syntax of its own. Only 4 entries use `kind: "module"`. The kind is as old
as the registry (`bbba0bbf`, #1115), and hoist.js was registered `script` in
that same commit, so this isn't drift from a later addition.

Minifying the 10 as modules saves 176 B of Brotli in total (webmcp -51,
nav-pipes -77, lens-webmcp -63, lens +51), so bytes are no reason to move. The
reason is semantics: as a script, Oxc may assume sloppy-mode rules (Annex B
block-function hoisting) that a module doesn't have, which is gotcha 121 run the
other way. None of the 10 declares a function inside a block (an acorn walk,
2026-12-07), so the shipped bytes were never wrong; the registry now says what
the browser does.

Flipping the rows exposed a hole in the picks: `freshness()` keyed a pick on
its code digest and engine versions but not on its kind, so the build would
have replayed every script-mode pick for the 10 new modules. Picks now record
`module` and go stale when it changes (a red-green test in
`contract-a-comment-edit-keeps-a-minify-pick-fresh`). A full re-pick:

| | files | shipped Brotli B | Δ |
|---|---:|---:|---:|
| unchanged rows (the control) | 17 | 42,164 | 0, same pipeline on every file |
| flipped to module | 10 | 52,852 to 52,737 | -115 |

nav-pipes moved 89 B (oxc>terser to swc), lens 23, infotip 14 and lens-webmcp 11.
Three got bigger: tooltip +17, nav-tips +3 and webmcp +2. The smallest
module-correct output there is larger than the old script-mode pick, and a
script-mode pick isn't an option for a file the browser runs as a module.

## Lightning CSS and other CSS minifiers, 2026-12-07

141 inputs (1,473,210 B) captured from one uncached build through
`tools/lib/css-parse.ts`; harness [dependency-doctor/css.ts](dependency-doctor/css.ts),
bespoke passes in [dependency-doctor/css-order.ts](dependency-doctor/css-order.ts).
Baseline Lightning output: 296,233 B Brotli; the repeat matched exactly.

- **`targets` costs bytes.** Current majors +1,148 B, Baseline widely
  available +1,758 B: targets add fallbacks. No `targets` stays.
- **Bun's minifier** +101,360 B (it lowers syntax for its default targets).
  **esbuild** +569 B, yet it's 30,712 B smaller raw: smaller raw text can
  compress worse. **cssnano 10** default +420 to +520 B, advanced +410 B.
  **clean-css** level 1 crashes on 8 inputs, level 2 on 34.
- **csso deletes rules.** csso's apparent -6,687 B (Lightning, then csso with
  `restructure: false`) loses 990 declarations, all inside `@media` and
  `@supports`: it drops whole media rules written in range syntax
  (`@media (width<=340px)`). Disqualified. Its full restructure mode was
  2,106 B worse than restructure off, because merged rules repeat less.
- **Bespoke value tightening** (`tightenCss` in `tools/lib/css-parse.ts`, run
  on Lightning's output): -506 B Brotli, -8,698 B raw, with 0 declarations lost
  or gained per (at-rule, selector, property) on all 141 inputs. It deletes
  only spaces, and asserts that on every call. A first version also rewrote
  `bold` to `700` for 19 B more; dropped so that assertion holds. The Lightning
  re-minify oracle can't vouch for 81 inputs, since Lightning keeps `var()`
  values as raw tokens, which is why the browsers decide (below).
- **The browsers agree.** `bun run parity:diff` against `6c597190`, every
  changed page in Chromium 158, Firefox 159 and WebKit 27.2 (201 readings,
  controls passing): every reading is "same" or noisy except 4 pages. A
  base-against-base placebo reproduces the diffs on `/garage/round-trip`,
  `/inbox` and `/garage/horizon`, so the harness causes those. The fourth,
  `/garage/dictionary`, prints its own transfer size, which moved from 7,905
  to 7,917 B; WebKit reports no size, prints the same fallback sentence in
  both builds, and reads "same". Shipped: -801 B over the 541 `.br` twins
  (3,849,991 to 3,849,190), -9,975 B raw across CSS and HTML. Shipped in
  `tightenCss`.
- Sorting selectors (+357 B) and declarations (+1,573 B) lose in total but win
  on 28 and 37 inputs, so they only pay as per-input picks. Every per-input
  pick that needs no browser check totals -384 B (0.13%), too little to carry
  a CSS pick file beside the JS one; not built.

## Playwright launch settings, 2026-12-07

All 16 browser checks launch `{ channel: chromeChannel(), headless: true }`,
so one sweep covers them. Harness
[dependency-doctor/playwright.ts](dependency-doctor/playwright.ts): launch, 5
pages (`/`, `/about`, `/garage`, `/writing`, `/photos`) each in a new context,
one screenshot each, close; 12 rotating rounds after a warmup, on `d1078512`
with load average 15 to 17 from sibling sessions.

| candidate | launch ms | 5 pages ms | close ms | total ms | rendering |
|---|---:|---:|---:|---:|---|
| baseline: `channel: "chrome"` (158) | 304 | 1,397 | 225 | 1,916 | GPU raster |
| baseline (repeat) | 289 | 1,410 | 227 | 1,942 | same |
| headless shell 1254 (158.0.8127.18) | 216 | 1,027 | 19 | 1,256 | software raster |
| Chrome for Testing 1254 | 579 | 1,526 | 85 | 2,160 | same as baseline |
| `--disable-gpu` | 264 | 1,277 | 225 | 1,797 | software raster |
| `--disable-extensions --disable-component-update` | 309 | 1,365 | 228 | 1,906 | same as baseline |
| `--headless=old` | 293 | 1,376 | 229 | 1,904 | same as baseline |
| `channel: "chrome-canary"` (161) | 345 | 1,501 | 217 | 2,282 | its own |

The two baselines sit 26 ms apart. Only the headless shell clears that by a
wide margin: -660 ms (-34%), and its close takes 19 ms where Chrome takes 225.
`--headless=old` matches the baseline, which fits Chrome 132 having removed the
old headless mode from the Chrome binary. Disabling extensions buys nothing
because Playwright's profile has none.

What the oracle needed before it could say "same":

- **A pinned clock.** The first run showed every page with 4 hashes in every
  candidate: the run spanned 4 minutes and the taskbar clock paints the minute.
  Each context now gets `clock.setFixedTime`.
- **A settled page.** With the clock pinned, every page still showed 2 hashes,
  because `nav.js` sometimes fills the taskbar (clock, tray, pressed button)
  after `load`. The oracle is now its own pass, after the timing: each page
  loads with network idle and a filled clock, twice per candidate, and the two
  hashes must agree. `/photos` still differs by 2 pixels in one column between
  GPU-raster loads; the other 4 pages settle exactly.
- **A 200 per page.** The first attempt served a directory as a 404, which
  would hash the same in every candidate.

Settled, the candidates form 3 rendering families: GPU-raster Chrome 158 (the
baseline, Chrome for Testing, both no-op flags), software raster (the shell and
`--disable-gpu`, equal on every pixel of all 5 pages), and Canary 161. Against
GPU Chrome, software raster moves 28% to 42% of pixels with channel deltas up
to 107, and leaves `innerText` identical on every page. `--disable-gpu` alone
is 6% faster, inside the margin I'd trust at this load, so the shell's speed
comes from its smaller binary rather than from software raster.

Not changed. The shell would save about 0.66 s per check run, but it renders
different pixels than Chrome does, and 3 tools write pixels that ship (lens
seeds, OG cards, the OG video). Checks that diff a page against itself in one
run (paint-diff, check-minify-diff) could switch safely. That choice is the
owner's.

## bun install, 2026-12-07

bun 1.4.6, a throwaway checkout of `d1078512` outside `.claude/worktrees` (a
nested worktree resolves its parent's node_modules), harness
[dependency-doctor/install.ts](dependency-doctor/install.ts). Each timed
install starts with node_modules gone from the root and all 5 workspaces and
links from the warm shared cache, which is what a new worktree pays. Cold
candidates get a private empty cache and download everything. 5 rotating rounds,
2 for the cold ones; disk is `du -sk node_modules`. Oracle: an uncached
`bun run build` after each candidate's install stages the same `.build/public`
bytes as the baseline's, and all 10 did.

| candidate | ms, median (min to max) | node_modules KiB |
|---|---:|---:|
| baseline (`linker = "isolated"`, `globalStore = true`) | 1,762 (1,732 to 1,829) | 495,960 |
| baseline (repeat) | 1,733 (1,726 to 3,988) | 495,960 |
| `linker = "hoisted"` | 1,759 (1,753 to 1,902) | 770,540 |
| `globalStore = false` | 1,759 (1,697 to 1,814) | 613,928 |
| `--backend=hardlink` | 3,673 (3,620 to 3,797) | 495,960 |
| `--backend=copyfile` | 3,060 (2,243 to 3,492) | 492,952 |
| `--backend=symlink` | 2,304 (2,235 to 2,421) | 492,952 |
| no-op (tree already installed) | 21 (17 to 22) | 495,960 |
| cold cache | 11,469 and 19,626 | 497,052 |
| cold cache, `globalStore = false` | 13,228 and 17,339 | 619,644 |

- **The shipped config is already the best row.** Hoisting and turning off the
  global store cost nothing in time and add 274 MB and 118 MB per checkout. The
  1,762 ms baseline is linking, since a no-op install takes 21 ms.
- **The default backend wins.** On APFS bun clones files, and every explicit
  backend is slower: symlink +31%, copyfile +74%, hardlink 2.1x.
- **Cold installs are network-bound.** The 2 cold samples per candidate span
  8 s, wider than the gap between candidates, so the global store's effect on a
  cold install is unmeasured here. A median of 2 is just the larger sample, so
  the table gives both.
- Disk grew from 2026-11-22's 298 MB to 496 MB under the same settings. I didn't
  trace what grew; packages built in place (av2-tone, timbrado's engine) are
  my first guess.

Nothing to change.
