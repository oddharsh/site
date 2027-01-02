# Gotchas

Traps this repo has already paid for. Code comments cite them by number
("gotcha 16"), and `contract-gotcha-numbers-resolve` fails if a cited number
has no entry, so numbers are permanent: retire an entry by deleting it, never
by renumbering. The long-form history of each one is in git
(`git log -p -- CLAUDE.md`, before 2026-10-03).

Each entry ends with a `Checked by:` line. It names the files that fail when
the mistake comes back, and each of those files cites the gotcha by number, so
a deleted or renamed check breaks the link loudly. An entry nothing can check
says `nothing (judgment)` when someone has to remember it, `nothing (fails
loudly)` when the mistake already errors on its own, or `nothing (how to
measure)` when it's a method rather than a rule. Some named checks run in
`validate`; others are commands you run by hand, like `served:check`.
`contract-gotcha-numbers-resolve` holds every line to this.

When you add a gotcha, try to make it checkable before you write it down. A
`judgment` entry is the last resort, because nothing fails when an agent
skips it.

## Gotchas

1. **Thumbnail 404s must be uncacheable.** A miss under `/images/*` would
   inherit the immutable cache rule, so `/images/<thumb>` stays worker-first
   and the Worker clamps the 404. A re-encode mints a new `/i/` URL, so there's
   no version to bump.
   Checked by: nothing (judgment).

3. **Rotate photos by sample permutation, never in the DCT domain.**
   `jpegtran -rotate` is only lossless when the constraint edge is iMCU-aligned
   and degrades silently without `-perfect`. `zenc square|resize --orient N`
   permutes decoded pixels instead, exact at any size. The progressive reorder
   of the R2 copies is `zenc jpegtran`, a byte-exact port of mozjpeg's.
   Checked by: `tools/tests/contract-photo-pipeline-failures.test.ts`.

6. **EXIF orientations 5-8 swap width and height.** Transpose source
   dimensions before writing `metadata.json`.
   Checked by: nothing (judgment).

7. **`<picture>` falls back on unsupported TYPES, never on decode failures.**
   If broken-image reports appear, demote AVIF; adding `<source>` tiers won't
   help.
   Checked by: nothing (judgment).

8. **No `<a>` inside `<a>`.** Artist links inside a track row are
   `<span class="np-artist-link" role="link" tabindex="0" data-href>` plus a
   delegated click handler.
   Checked by: nothing (judgment).

10. **Gate hover features on `(hover: none)`.** Touch long-press fires
    synthetic mouseover.
    Checked by: nothing (judgment).

11. **`will-change` is earned per interaction.** Toggle it around the hover
    lifecycle; a permanent one holds a compositor layer.
    Checked by: nothing (judgment).

13. **Anything that rebuilds a Response must preserve `encodeBody`.** It's
    write-only and has no getter. `new Response(r.body, r)` keeps it;
    `new Response(r.body, { status, headers })` drops it and the runtime
    double-compresses. Rebuild with the response as init, then mutate headers.
    `contract-encodebody-survives-a-rebuild-in-workerd` checks the shapes in
    real workerd. Also: the Worker sees a rewritten `Accept-Encoding`, and the
    edge down-converts br for clients that don't take it, so don't negotiate
    compression in the Worker.
    Checked by: `tools/tests/contract-encodebody-survives-a-rebuild-in-workerd.test.ts`, `src/worker/tests/contract-the-speculation-ledger.test.ts`.

14. **Deltas are dcz (zstd), plain responses are brotli q11.** dcz wins on
    decode time, which scales with the reconstruction rather than the delta.
    Level 19 is optimal at this size. `src/dict/{a,p,f}-dict` are committed
    because a dictionary must be bytes a browser already holds; the roll
    (`bun run dict:roll`) reads production. Probe an engine's dictionary
    support with a no/right/wrong-dictionary control: an engine that ignores
    the option still decodes, so the failure is silent.
    Checked by: `tools/check-q11.ts`.

15. **Read a browser feature off two signals, and suspect the instrument
    first.** For Early Hints: `initiatorType === "early-hints"` plus a fetch
    duration too short for the bytes. Two
    unrelated origins failing identically means the harness is lying. Confirm
    paint claims in a visible window.
    Checked by: nothing (how to measure).

16. **Only `src/worker/index.ts` may import `cloudflare:workers`.** Everything
    else is also imported by the contract suite outside workerd. Tracing is
    injected (`installTracing`) instead. Nothing cal imports may reach
    `cloudflare:workers`, directly or transitively.
    Checked by: `src/worker/tests/contract-census-never-publishes-a-refused-check.test.ts`.

17. **`script-src` is per-document sha256 hashes, computed at build.**
    `lib/csp-hashes.ts` ships empty and build step 7c fills it; a path with no
    entry falls back to `'unsafe-inline'`, and the build fails below 40
    covered documents. Event-handler attributes can't be hashed and fail the
    build. Worker-rendered `lunaPage` output hashes its own. Island fragments
    (`islandResponse`, cal's slot list) send `script-src 'self'` with no
    hashes, since `innerHTML` never runs their scripts. `bun run browser:check` is
    the browser check: it records every `securitypolicyviolation` on every page.
    Checked by: `src/worker/tests/contract-worker-pages-hash-their-inline-scripts.test.ts`.

18. **`scrollbar-color` inherits and disables `::-webkit-scrollbar` rules.**
    So does a non-auto `scrollbar-width` on the element itself. Reset to
    `auto` and give Firefox the standard property behind
    `@supports (not selector(::-webkit-scrollbar)) or selector(:-moz-focusring)`.
    Don't use `(-moz-appearance:none)`: Lightning CSS strips the prefix from a
    non-first operand (lightningcss#710, fix in #1316), so the arm applies
    everywhere.
    Checked by: nothing (judgment).

19. **No backticks in CSS comments inside `/*min*/` template literals.** They
    end the JS literal.
    Checked by: nothing (fails loudly).

20. **An edge feature that rewrites HTML after the Worker breaks anything
    derived from the Worker's output**, dictionaries first. Derive from the
    wire or verify the wire equals the build. Prune dictionary snapshots by
    commit time, never mtime (`git checkout` resets mtime).
    Checked by: `tools/check-served.ts`.

23. **An AI Gateway id is a hard dependency.** A wrong id fails inference
    rather than falling back, so it comes from config, never a literal.
    Gateway caching stays off where a repeated request should get a fresh
    answer.
    Checked by: `src/worker/lib/tests/contract-serendipity-event-tags.test.ts`.

24. **`deploy:promote` reads `checkpoints.json` from your working tree.** Ramp
    from a fresh worktree at `origin/main`, or the changelog row is silently
    skipped.
    Checked by: `tools/deploy-promote.ts`, `src/worker/tests/contract-encode-read-the-container-decode-nothing.test.ts`.

25. **After changing a secret, don't ramp a version built before the change.**
    Secret versions carry no alias, so the ramp skips them; a version built
    later inherits the current secret set. Check with
    `bun run cf workers versions get <id> --worker aadhar-sh`.
    Checked by: nothing (judgment).

26. **`run_worker_first` caps at 100 RAW rows.** Duplicates count. The list is
    derived from `src/worker/routes.ts`; check for a covering wildcard before
    adding a row.
    Checked by: `src/worker/tests/contract-the-route-list-derives-every-route-list.test.ts`.

27. **A red `github-advanced-security` check is usually Copilot's agent
    failing, not your diff.** The tell is `CAPIError: 400` in the job log
    (`gh run view <run-id> --log-failed`, where the run id is the middle
    number in `details_url`). It isn't required and gates nothing.
    Checked by: nothing (judgment).

28. **A bun pin change must preserve build bytes.** `/a/` and `/i/` are
    content-addressed, so `bun run bun:pin` gates a candidate on a
    byte-identical build. Keep both `bun run test` and `bun run test:node`:
    they disagree on real runtime facts.
    Checked by: `tools/bump-bun-pin.ts`.

29. **Run cf through `bun run cf` or `tools/lib/cf.ts` (node plus the pinned
    entry file), never `npx` or `bun x`**, which fetch whatever they can't
    resolve.
    Change a Workers Builds command in the dashboard FIRST, then
    `config/infra.json`.
    Checked by: `tools/tests/contract-the-typescript-quarantine.test.ts`.

31. **`_headers` rules combine rather than override.** Two `Cache-Control`
    values ship as one malformed header. To replace one, put the narrow rule
    AFTER the glob and detach with `! Cache-Control` first; a detach above the
    rule it targets does nothing.
    Checked by: nothing (judgment).

32. **`bun run pages:check` lints page text and is required.** It bans em
    dashes in the prose of every static page and every document the Worker
    renders (`tools/lib/prose-dashes.ts` says what counts, since 2026-11-28),
    and bans AI filler and "X, not Y" negations in the quiz and editorial
    fields only; lint your own diff for the rest. A tool frame shown only for
    an inspected target is out of its reach. #1001 folded CI into
    one job on 2026-09-28 and left it out until 2026-10-14; `contract-ci-required-gate` now fails
    if `validate` stops running it.
    Checked by: `tools/check-page-contracts.ts`, `tools/tests/contract-ci-required-gate.test.ts`.

33. **A speculation rule can't be measured from the page or from an agent's
    backgrounded tab.** Count at the origin (`Sec-Purpose`) from a headful,
    visible window, beside a control that does reach it. The probe that did
    this left the tree on 2026-10-24: `git show 8c013511:tools/speculation-probe.ts`.
    Checked by: nothing (how to measure).

34. **Read every hunk `oxlint --fix` produces.** `no-useless-spread` broke a
    `TypedArray.map` once; that rule is off.
    Checked by: nothing (judgment).

35. **Editing a hashed `/a/` asset re-mints every page that references it,
    and a comment is free.** Minification strips comments, so the hash holds.
    Grep built pages for the asset's URL to see the bill.
    Checked by: nothing (judgment).

36. **Workers Free: 50 subrequests per invocation, and CPU clamps under
    load.** Every fetch counts, and every redirect hop. KV and D1 were believed
    to count and production says they don't: on four days in 2026-09/10 the
    /around crawl hit the cap and its KV put and D1 batch still succeeded in
    the same invocation (lib/budget.ts). Local workerd enforces no cap at all
    (1,200 fetches pass), so `bun run dev` can't reproduce one. A fan-out
    that catches per-item errors will silently degrade every item when it
    hits the cap. Meter hops with `meteredTransport`, the only way a ledger
    sees a redirect chain. Count the failures on a span; measure CPU
    off `cpuTime`, never status codes. Pin a version with the FULL UUID in
    `Cloudflare-Workers-Version-Overrides`. A workflow's conclusion doesn't
    say whether a release shipped: ask `bun run deploy:plan --status`.
    Checked by: `src/worker/tests/contract-lens-compare-stays-under-the-subrequest-cap.test.ts`, `src/worker/tests/contract-no-cron-tick-outspends-the-subrequest-cap.test.ts`.

37. **`Bun.Image` is the OS imaging stack.** It's fine for a throwaway
    thumbnail and wrong for a served tier: fatter output, no 16-bit HEIF
    decode, and `resize` differs by backend unless `Bun.Image.backend = "bun"`.
    It validates no encoder option (oven-sh/bun#40490).
    Checked by: nothing (judgment).

38. **Bun is the toolchain; node stays for `test:node` and 3 measurements.**
    They are `cpu:sweep` (V8, like workerd) and two cf calls. cf's bin is a node
    script that declares `engines.node`, and publishing and account calls run
    it under bun anyway since 2026-12-26. Measured on cf
    1.4.0 under bun 1.5.0 (2026-12-26), against a local stand-in for the
    Cloudflare API: `deploy --prebuilt` for 4 Workers, `workers versions
    create --prebuilt` with the site's 3,070 asset files, and 15 account
    commands sent the same requests as node. One metadata field differed, the
    installed version of `amaro`, which bun reads correctly.
    `cf workers check` is the exception, and it fails silently. It calls
    Miniflare's `dispatchFetch`, which needs fetch to honour
    `{ dispatcher }`; bun doesn't (oven-sh/bun#39247), so the call goes to the
    real example.com, the Worker never starts, and the command exits 0 with a
    1-sample profile where node records 35. cf's upload dry run works, but
    bun's zlib prints a gzip size about 1.8 KiB smaller, a step in
    perf-history's `worker_gzip` that no change caused. `installedCfCommand` in
    tools/lib/cf.ts sends both to node. Check support per command, never per
    tool.
    Checked by: `tools/tests/contract-the-cf-helper-reads-what-the-config-declares.test.ts`.

39. **A dev server on your port may belong to another checkout.** Check the
    process's cwd (`lsof -a -p <pid> -d cwd`) before trusting a response, and
    bind an explicit free port.
    Checked by: nothing (judgment).

40. **Resolve paths from a named anchor, and keep `set -euo pipefail`.**
    `$SCRIPT_DIR/..` silently changes meaning when a script moves. `$?` after a
    pipe is the LAST command's; under zsh the first stage is `$pipestatus[1]`,
    under bash `${PIPESTATUS[0]}`. An empty array under bash 3.2 `-u` needs
    `${A+"${A[@]}"}`.
    Checked by: `tools/tests/contract-committed-shell-scripts-fail-loudly.test.ts`.

42. **JSDoc type tags are inert in `.ts` files.** Write real annotations; a
    contract test fails on a JSDoc type tag in `.ts`.
    Checked by: `tools/tests/contract-the-typescript-quarantine.test.ts`.

43. **`avifenc --jobs` changes output bytes.** 1 differs from 2+. Treat every
    concurrency flag on an encoder feeding `/i/` as a quality flag.
    Checked by: nothing (judgment).

44. **A worktree under `.claude/worktrees/` resolves modules from the
    parent's `node_modules`.** Validate dependency removals from a detached
    worktree outside the checkout with a fresh install. Only
    `rm -rf node_modules && bun install --frozen-lockfile` really removes a
    package.
    Checked by: nothing (judgment).

45. **On macOS, `mkdtemp(tmpdir())` returns `/var/...` and anything that
    canonicalises reads `/private/var/...`.** `realpath` fixture roots, and
    use `import.meta.main` for main-module guards.
    Checked by: `tools/tests/contract-main-module-guards-survive-a-symlinked-path.test.ts`.

46. **Anything derived from a content-addressed file must be regenerated when
    the hash moves.** `bun run derive:check` compares each derived artifact
    against the inputs recorded in `config/derivations.json`;
    `-- --lock` re-records after a deliberate regeneration.
    Checked by: `tools/tests/contract-derived-artifacts-name-what-they-were-made-from.test.ts`.

48. **The site config is TypeScript, and older readers get a projection.**
    `tools/lib/site-config.ts` turns `cloudflare.config.ts` into the
    wrangler.jsonc shape in memory, for the workerd boot, check-infra and the
    contract tests. Local
    dev is `config/dev/`, an overlay `tools/dev.ts` boots in bare workerd.
    Checked by: nothing (fails loudly).

49. **Read bun test's counts from its summary rows, never from anywhere in the
    output.** An unanchored `/(\d+) fail/` matched "D1 fails" in a passing
    test's name and filed RED issues against a healthy bun for two nights
    (#1122, #1124). Use `suiteCounts()` from `tools/lib/bun-gates.ts`. A
    count with no `(fail)` row beside it is the tell.
    Checked by: `tools/tests/contract-the-bun-pin-is-declared-once.test.ts`.

50. **`cf workers versions create` provisions, and no flag turns it off.**
    Audited first on 2026-10-05, last on the tree pin 1.1.0 (2026-12-15).
    The site publishes through cf since 2026-12-06:
    `tools/build.ts` step 9 bundles the Worker, `tools/lib/build-output.ts`
    lays it out as the Build Output tree, and `cf ... --prebuilt` uploads it, so cf never
    delegates to wrangler on that path. `cf deploy` takes
    `--provision=false`. `cf workers versions create` still hardcodes
    `resourcesProvision: true` and `experimentalAutoCreate: true` and exits 1
    on that flag, so a branch build would create any kv, d1, r2, queue or other
    provisionable binding it can't find. `build-output.ts` refuses to write a
    tree that leaves cf anything to create: kv and d1 need an id, r2 must name a
    bucket `config/infra.json` declares, and a binding type it has no rule for
    fails. What it can't see: an r2 bucket declared in infra.json but deleted
    from the account gets re-created by a branch upload.
    Publishing and account work both run the one cf that `bun.lock` pins,
    through `tools/lib/cf.ts`. cf renames subcommands between releases (rc.7
    dropped 5 that beta.12 had), so a test reads the installed cf's command
    manifest and fails when a caller names a command or flag it lacks.
    Tools that `fetch` the API take their token from `apiToken()` in
    `tools/lib/cf.ts`, which reads the profile file `cf auth whoami` names,
    since cf has no command that prints its token. Re-audit when
    `versions create` ships a no-provision switch.
    Checked by: `tools/tests/contract-the-build-output-provisions-nothing.test.ts`, `tools/tests/contract-infra-check-compares-declared-against-observed.test.ts`, `tools/tests/contract-the-cf-helper-reads-what-the-config-declares.test.ts`.

51. **A Rust compiler bump can fail strict Clippy on unchanged source.**
    Rust 1.99 adds `chunks_exact_to_as_chunks`; fixed-size pixel loops use
    `as_chunks::<N>().0.iter()` and `as_chunks_mut::<N>().0.iter_mut()`.
    Both retain the old iterator's treatment of a trailing partial chunk.
    Run zenc's tests and `clippy --all-targets -- -D warnings`, including its
    example, then compare encoded output and reproduce the committed histograms.
    Checked by: nothing (judgment).

52. **A Bun canary's `--version` does not prove it has `bun check`.** The
    installed binary and the 2026-10-06 npm canary both reported 1.4.3 but
    predated the checker. GitHub's later canary at `bbdc5a519` had it.
    Verify the full `Bun.revision` and `bun check --help`. The pin followed
    the rolling GitHub canary from 2026-10-06 until release 1.4.3 carried the
    checker; when selected, the shared installer verifies its digest and
    commit, then records both in `bun.install.json` beside Bun.
    Bun's checker also lacks `--showConfig`. Use
    `--listFilesOnly --noResolve` to discover files selected directly by a
    config, separately from the import graph.
    On 2026-10-06 the rolling archive hashed to `07b1b4b6`, matching the
    GitHub asset digest, while Bun's `SHASUMS256.txt` named `08d2883f`.
    Keep the API digest check; do not trust the manifest as a workaround for
    an API 403. Retries cannot fix that 403 either: Workers Builds reads the
    API with no token from shared Cloudflare IPs, where other tenants drain
    the 60 requests an hour, and build 8358ea90 (2026-10-08) died on four
    403s two seconds apart. Any API failure now reads the same digest and
    commit from github.com's release pages (all 34 digests matched the API's
    that day). `INSTALL_BUN_METADATA=pages` forces that path, and
    canary.yml runs it nightly so a GitHub markup change shows up there
    rather than in a deploy.
    Checked by: `.github/install-bun.sh`, `tools/typecheck.ts`.

54. **A background CI step can weaken the gate without failing it.** Since
    2026-10-06 `validate` runs independent checks as Actions `background`
    steps. Two of the contract tests that read `.build/` skip ("needs a
    build") when it is missing, so a suite started beside the build passes
    with less coverage instead of failing. `lint` and `typecheck` both open
    with `gen-runtime-types.ts`, which writes cf-garage's types
    on a fresh checkout. Before backgrounding a step, list what it writes and
    what reads it; `contract-ci-required-gate` holds the edges known today.
    Checked by: `tools/tests/contract-ci-required-gate.test.ts`.

55. **A tripwire that walks `servedFiles()` never reads `src/client` or
    `src/styles`.** `servedFiles()` walks `AUTHORED_ROOTS` (`public`,
    `src/pages`, `src/content`), the roots that used to be `www/`. Islands and
    stylesheets left them in the 2026-08-18 split, so the taste scan
    (invariant 9) never read luna.css or any island. A web font in `prose.css`
    built clean until #1249. Checks 3 and 10 named both roots but read them
    flat, missing `src/client/garage/` and `src/client/lwe/`. A tripwire takes
    those roots from `shellFiles()` in `tools/build.ts`, and proves its reach
    by planting a violation in a file only the new list covers. A widened scan
    that reports nothing new looks exactly like one that reads nothing.
    Checked by: `tools/build.ts`.

56. **Top-level I/O in a lazily imported module works only while the bundler
    inlines it.** The Worker ships as one module. esbuild, wrangler's bundler,
    turned `await import("./x.ts")` into an `__esm` initializer that ran inside the
    request, so `crypto.getRandomValues`, timers and `fetch` at the module's
    top level work. The same module runs in global scope when workerd loads
    it as its own module: `no_bundle`, `find_additional_modules`, a split
    build, or a test harness with one module per file. There random values
    and timers throw "Disallowed operation called within global scope" under
    either module registry; `fetch` throws too under the old registry, and
    goes out under `new_module_registry`. Under that flag `process.cwd()` reads
    `/`, where the handler sees `/bundle`. Measured 2026-10-09 on both shapes.
    Nothing in the Worker lazy-loads today; if something does, keep its top
    level to definitions and do the I/O in a function the handler calls.
    Checked by: `tools/tests/contract-the-worker-imports-nothing-lazily.test.ts`.

57. **A CPU factor per runner model can't see one slow runner.** The CPU
    sweep scales each GitHub runner's CPU model to the EPYC 7763 by a fitted
    factor. On 2026-10-09 one EPYC 9V74 read every route 1.27x higher than the
    model's six other runs. The gate failed six routes on #1273, a PR that
    changed no Worker byte. Refitting the factor wouldn't have saved it: a
    factor is a model's usual runner, and this runner was unusual. The control's
    spread (its IQR) missed it too, at 0.30 ms, because a host that's slow all
    over reads tight. Its median caught that runner, 33% over its reference,
    and missed the next ones: a slow 9V74 slows a 2 ms route less than a 15 ms
    one, so on #1771's run the control read +6.5% while every heavy route read
    1.24 to 1.40x and `/radar` failed. Now the heavy routes judge the host:
    `config/cpu-budget.json` `reference` holds each one's usual median, and
    a run whose routes read more than 15% off it, at the median ratio, is
    inconclusive. The median keeps the route a PR slows from excusing itself.
    Checked by: `tools/tests/contract-cpu-sweep-can-tell-slow-from-fast.test.ts`.

58. **Cloudflare's on-demand CPU profile reads wall time on a quiet Worker.**
    `cf workers versions profile` samples a live isolate, and between this
    site's requests that isolate sits idle. The idle time isn't recorded as
    `(idle)`: each gap lands on the first JS frame that runs after it, so
    request entries, KV and Cache API resumptions, and whatever helper happens
    to be on the stack soak up seconds. On 2026-10-09, 10 s of `/cache`
    traffic, which Workers Logs bills at about 1 ms a request, profiled as
    7.85 s of CPU with 2 s on a string helper in `lib/tui.ts`. It also only
    sees warm isolates, while a real visitor here almost always lands on a cold
    one. Rank and cost with billed `cpuTimeMs` from Workers Logs (`cf o11y
    telemetry query`, grouped by `$metadata.trigger`), then profile the cold
    request in node with real KV values, the way `tools/cpu-sweep.ts` does.
    Checked by: nothing (how to measure).

60. **An edge check that asserts an absence passes on any page that isn't
    production.** `infra:check`'s edge tier never asked who answered. On
    2026-10-13 an agent sandbox's egress proxy answered every aadhar.sh
    request with a 67-byte `text/plain` 403, and the run read it as the
    zone: `speed-brain-off`, `rocket-loader-off` and `webmcp-bridge-off`
    held, because an error page lacks every header and script, while HSTS,
    brotli and h3 read as 8 drifts. The 0-RTT probe did the same at the
    TLS layer and reported "rejected" for handshakes that never connected,
    and the agent Markdown sweep counted the six `text/plain` surfaces as
    answering. Edge reads now go through `servedByEdge`: only answers that
    carry `cf-ray`, which Cloudflare stamps on every response it serves (a
    401 included), are measured. The probe counts a resumption only after a
    handshake completed, and the sweep passes only when every probe was
    measured. Each miss is an advisory now. The contract test replays the
    proxy's exact bytes, with and without `cf-ray`.
    Checked by: `tools/tests/contract-infra-check-compares-declared-against-observed.test.ts`.

61. **A dedicated worker enforces the CSP on its own script, never the
    page's.** Measured in Chrome 152 on 2026-10-13 with a page and a module
    worker that each did or didn't allow `'wasm-unsafe-eval'`: the worker's
    WebAssembly compile followed only the worker response's header, and a
    worker served with no CSP compiled freely under a page that forbade it.
    So `/garage/av2`'s decoder takes the token on its worker script alone
    (`public/_headers`, `/a/av2-decode.*`), and the page keeps the hashed
    document policy. Two traps around it: a `_headers` CSP rule combines with
    the `/*` one (gotcha 31), so it needs `! Content-Security-Policy` first;
    and a module that sets `onmessage` on `globalThis` outside a worker keeps
    Bun's event loop open, so a contract test that imports it never exits.
    Checked by: nothing (judgment).

62. **A clean diff after a generator can't tell "unchanged" from "never
    written".** `og-cards.yml` decides whether to open a PR from
    `git status` after the bake. Its first dispatch (run 38481736111,
    2026-10-13) went green and proposed nothing: cards had been zenc JPEGs
    since 2026-09-16, the workflow never built zenc, and
    `gen-og-cards.ts` caught each card's error, printed `0/1 cards
    written` and exited 0. A failed card leaves its old JPEG in place, so
    the tree read clean and the next step printed "Every card already
    matches what production renders". #1317 builds zenc in the workflow
    and exits 1 when any card fails; the next dispatch built it, wrote the
    card and opened #1318. Any generator whose output is committed owes its
    caller an exit code, because the diff can only show what changed.
    Checked by: `tools/photos/gen-og-cards.ts`.

63. **An edge 504 with origin status 0 is usually a cache miss, not an
    error.** Zone analytics for 2026-09-14 to 10-14 held 18,921 of them
    and none reached a visitor. `requestSource` splits them: 14,398
    `edgeWorkerCacheAPI` (a `cache.match()` miss, which Workers sees as
    `undefined`) and 4,523 `earlyHintsCache` (an Early Hints lookup for a
    URL with no cached `Link`). The control is the same source's other
    rows: hits log 200 and `cache.put` logs 204. Filter
    `requestSource: "eyeball"` before reading any 5xx count, as the
    dashboard does.
    Checked by: nothing (how to measure).

64. **A Worker can't reach its own route with a global `fetch()`.** A
    same-zone fetch to a URL that a route claims skips the Worker and goes to
    the zone's origin, and this zone has none, so the request ends in a 522.
    The serendipity cron self-dispatched its tag pass to
    `/serendipity/tag` that way, and all 55 POSTs from 2026-10-02 to
    10-14 failed with nothing visible beyond `tag: {error: "tag 522"}` on a
    log line. Call yourself through `ctx.exports.default.fetch()` (a fresh
    invocation, one subrequest) or `withSelfFetch` (in-process, the same
    budget). The workerd cron test couldn't see it because the harness
    has no AI binding or secrets, so the dispatch skipped before it fetched.
    Checked by: `src/worker/tests/contract-every-cron-fires-in-workerd.test.ts`, `src/worker/lib/tests/contract-the-luma-session-jar.test.ts`.

65. **A catch on the promise you await doesn't clear the one you handed
    `ctx.waitUntil`.** index.ts's cron helper passes the same promise to
    both, so `await cron(...).catch(() => {})` keeps the next job running
    and still ends the invocation as `scriptThrewException`. Measured
    2026-10-14 in local workerd: that shape reports `exception`, a bare
    throw reports `exception`, and a catch applied before `waitUntil` sees
    the promise reports `ok`. The daily 41 5 tick's comment said only the
    rethrow was dropped, while its status read exception every day for a
    month. Read that status in the GraphQL Analytics API
    (`workersInvocationsAdaptive`), which needs no observability scope;
    exactly 50 subrequests beside it means the Workers Free cap (gotcha 36).
    Checked by: nothing (judgment).

66. **The right answer was the longest option, so the quiz graded length.**
    On 2026-10-14 the right answer was the longest option on 191 of 202
    understanding-check questions, at a median 1.40x the wrong ones. Authors
    wrote it with its justification attached and the distractors as bare
    claims, so "pick the longest" scored 95% on pages the reader never
    opened. Option shuffling hid position and did nothing for length. The
    justification belongs in the option's `why`; each misconception gets
    the truth's level of detail. `validateUnderstanding` refuses a page
    where the right answer is the longest, or the shortest, on more than
    half its questions, and the contract test holds both guessers near
    chance site-wide with the median length ratio in 0.85 to 1.15.
    Checked by: `tools/tests/contract-quiz-answers-carry-no-length-tell.test.ts`.

67. **A package.json script named `lint` shadows `bun lint`.** Bun runs the
    script for `bun lint`, `bun lint .` and every flag but `--doctor`, so
    `bun lint` in a terminal still ran oxlint after the canary carried the
    built-in. Bun takes the built-in only when the script body itself says
    `bun lint`, a prefix like `bun tools/gen-runtime-types.ts &&` included;
    under 1.4.3, which has no linter, that same body recurses into the
    script. `bun lint --doctor` reads the config either way, so it can say
    "117 rules run natively" while the lint step runs something else.
    Measured 2026-10-15 on 408c9374b. The recursion ends in dozens of
    "exited with code 126" lines that never name the cause, and a canary
    can lack the linter while printing the same `1.4.4` as one that has it
    (+6c1eb067e against the pin's +9bcbf1ecb, 2026-10-17). So the script
    opens with `tools/check-bun-lint.ts`, which probes `bun lint --help` in
    an empty directory and stops the run with one message naming the
    installer; the contract's last two tests hold the guard and its control.
    Checked by: `tools/tests/contract-the-lint-script-reaches-bun-lint.test.ts`.

68. **The byte-identical build gate read the build's stopwatch.** From
    2026-10-13 `tools/build.ts` writes its phase timings to
    `.build/phases.json`, and the gate hashed all of `.build/`, so every
    candidate bun failed on that file alone and the canary tripwire went red
    on 408c9374b with "1 differing: phases.json". The file sits beside
    `.build/public`, so it never ships. `builtBytes` in `lib/bun-gates.ts`
    drops exactly that path, and a changed byte anywhere else, a served
    `public/phases.json` included, still fails. Anything else that records
    how long a build took belongs outside `.build/` or in `BUILD_TIMINGS`.
    Checked by: `tools/tests/contract-the-build-gate-ignores-only-the-stopwatch.test.ts`.

69. **A dated canary's npm sha can name a different commit from its
    binary.** The tarball's `package.json` version carries npm's `gitHead`
    (`+9bcbf1e`), and `bun --revision` carries the commit the binary was
    built from (`+9bcbf1ecb`). They agreed through 20261013.1, at 20261021.1,
    and again from 20261023.1. From 20261014.1 to 20261019.1 they didn't, on
    Linux x64 and macOS arm64 alike: each tarball shipped whatever the
    rolling `canary` release was at publish time under a newer commit's
    label (20261017.1 shipped `5f5799ed1`, the build the canary leg ran that
    afternoon), and the 20261015.1, 20261016.1 and 20261017.1 Linux binaries
    are byte-identical under three labels. No pin satisfies both: pinning the
    binary's sha fails the installer's second witness and pinning npm's
    fails its third. So the bumper's identity gate refused all six (#1373)
    and moved only when 20261021.1 matched. The next day it happened once
    more: 1.4.4-canary.20261022.1 is labeled `+38afee6`, the 1.4.4 release
    commit, and its Linux x64 binary is 20261021.1's `963452075` byte for
    byte. The installer refuses it under either sha. Read that red gate as an
    upstream mislabel and wait for a matching build; never relax the gate
    to pass one. Check a candidate by hand with
    `npm view @oven/bun-linux-x64@<version> gitHead` against
    `bun --revision` on the unpacked binary. Measured 2026-10-15; every
    build from 20261010.1 to 20261023.1 re-read 2026-10-23.
    Checked by: `.github/install-bun.sh`.

70. **Safari reads a fixed box's background-color, never its gradient.**
    Safari 26 dropped theme-color in tabs and tints its status bar and
    toolbars from the frontmost fixed box just inside each edge, using that
    box's computed `background-color` (`LocalFrameView::fixedContainerEdges`).
    The taskbar was drawn with the `background:` shorthand, which leaves the
    color transparent, so Safari had nothing solid to extend under it. The box
    must span 90% of the edge and stand taller than 10px, or WebKit samples
    pixels instead, and `backdrop-filter` disqualifies it (WebKit 319479). The
    wallpaper has no solid color either, so `html::before` is a 12px top
    sampler clipped to text it doesn't have: it paints nothing and still reads
    as opaque. On iPhone the top edge only counts under `viewport-fit=cover`
    (319479 again), so every page asks for it, and cover runs the page under
    the status bar, the notch and the home indicator: whatever the shell draws
    at an edge steps in by luna.css's SAFE AREAS insets (`--sa-*`,
    `--taskbar-h`). Measured 2026-10-16 in Chromium: with no insets the pages
    matched main pixel for pixel, and under `Emulation.setSafeAreaInsetsOverride`
    (59/34px portrait, 59px sides landscape) nothing tappable sat in an inset.
    This is undocumented WebKit behavior. If it moves, the old look comes back.
    (This was 67 in #1366; #1365's merge took the number and dropped the entry.)
    Checked by: `tools/tests/contract-safari-reads-a-solid-colour-at-each-edge.test.ts`.

71. **bun fmt reformats the HTML inside `html` tagged templates.** Prettier's
    default `embeddedLanguageFormatting = "auto"` treats a template tagged
    `html` as markup and reflows it, so `titleBar()` in
    `src/worker/lib/window.ts` emitted different HTML and the build's desktop
    freshness check refused to deploy. Templates the build doesn't compare
    would just ship the new markup. `bun fmt --debug-check` reported no change
    in meaning across 720 files while this happened, because the string is
    data to it. bunfig.toml's `[fmt]` sets it `"off"`. Measured 2026-10-16 on
    1.4.3-canary.20261013.1 by formatting the whole tree and building.
    Checked by: `tools/tests/contract-bun-fmt-keeps-out-of-what-it-would-break.test.ts`.

72. **bun fmt renumbers ordered lists in Markdown.** This file numbers its
    entries 1, 2, 3, then skips the retired ones, and the printer rewrote them
    to run consecutively: every gotcha after the first gap took a new number,
    and the 290 "gotcha N" references in 170 files pointed at the
    wrong entry. Markdown stays out of `[fmt]` entirely, since the docs here
    also hold version pins and tables that other checks read. Measured
    2026-10-16.
    Checked by: `tools/tests/contract-bun-fmt-keeps-out-of-what-it-would-break.test.ts`.

73. **bun fmt unquotes object keys, and lint rules read the result.** With
    Prettier's default `quoteProps = "as-needed"`, `{ "shape": ... }` in
    `src/client/lens.ts` became `{ shape: ... }`. The key means the same thing,
    and anti-slop's `no-shape-in-symbol-names` now saw an identifier and failed
    `bun run lint` in three files nobody had edited. `[fmt]` sets
    `"preserve"`. The formatter also drops parentheses it thinks are
    redundant (`(a || b) ? x : y` loses them), which broke a contract test's
    regex the same way. Measured 2026-10-16.
    Checked by: `tools/tests/contract-bun-fmt-keeps-out-of-what-it-would-break.test.ts`.

74. **Whatever reads a file's exact text breaks when bun fmt rewraps it.**
    Formatting everything on 2026-10-16 broke, in turn: the build's regex for
    THE CLIENT EDGE in `luna.css`; the design tokens `luna.css` must carry
    verbatim; `lwe/encoding.html`, which inlines its spec from
    `pipelines/lwe/specs/`; the generated files (`lib/desktop.*`,
    `lib/site-manifest.*`) and generated blocks (`nav-run.ts`, `lwe/ask.ts`)
    their checks compare byte for byte; two derivation digests; and 8
    contract-test regexes that spell out one-line source. A 9th, from a test
    written after that, turned up when the tree was re-formatted on
    2026-10-23. JSON is out because tools write it with
    `JSON.stringify(v, null, 2)` and the printer packs short arrays onto one
    line, so every `derive --lock` would fail `bun fmt --check`. With all of that in `[fmt].ignorePatterns`, the 504
    files that remain format with no `/a/` or `pd/` change: the served diff is
    the 46 `.src` twins and `sw.js`. The Worker bundle still changes bytes at
    the same size, because esbuild picks minified names by character
    frequency. A new reader of exact source text belongs in the ignore list,
    or matches with `\s*` where the formatter may wrap, as those 9 regexes
    have since the tree was formatted. The same re-format split a one-line
    `try { … } catch { … }` in `src/client/webmcp.ts` and left its
    `oxlint-disable-next-line` above the `try`, away from the line it
    excused. Lint reports the stranded directive as unused, so `bun run lint`
    catches this one; move the directive down onto the line it excuses.
    Checked by: `tools/tests/contract-bun-fmt-keeps-out-of-what-it-would-break.test.ts`.

75. **A playwright-core bump strands the canary's browser image.** The
    browsers leg in `canary.yml` runs in `mcr.microsoft.com/playwright`,
    pinned by tag and digest, and its pull step refuses an image whose
    version differs from the installed playwright-core. Dependabot moved the
    npm pin and never the image. #1364 moved playwright-core to 1.64.1 with
    the image left on 1.63.0, and the leg failed at the pull step, before any
    probe, on every nightly from 2026-10-15 to 2026-10-17. #1602 (1.65.0)
    arrived red the same way from `deps-pin.yml`. Since then `bump-deps.ts`
    carries the image: it reads the index digest from MCR (`curl -sI -H
    'Accept: application/vnd.oci.image.index.v1+json'
    https://mcr.microsoft.com/v2/playwright/manifests/v<version>-noble`
    prints it as `docker-content-digest`), writes it to
    `config/browser-image.json`, and holds playwright-core back while the
    `-noble` tag is missing. The pin left `canary.yml` because the App token
    that pushes bump branches has no workflows permission, and GitHub refuses
    its push of any file under `.github/workflows/`. A hand bump still moves
    both.
    Checked by: `tools/tests/contract-the-browser-image-matches-playwright-core.test.ts`.

76. **`avifdec -d 8` truncates a 10-bit image before converting it.** libavif
    hands a 10-bit 4:4:4 file to libyuv, which drops the YUV to 8 bits and then
    converts, so the 8-bit PNG lands up to 3 levels under the file's true
    pixels, 0.4 to 0.5 under on average, wrong on about 55% of samples.
    Measured 2026-10-17 against an exact conversion of each file's own YUV
    planes, for the shipped AV1 and the AV2 build alike: `-d 8` cost 0 to 1.8
    ssimulacra2 on the 11 /garage/av2 samples (nothing on the 8-bit gray
    Monochroms). `-d 16`, rounded once by `zenc frame`, has zero samples off,
    and so does /garage/av2's WebAssembly decoder. djxl's 8-bit output rounds,
    so until then every AVIF and AV2 score on the /pixel-peeper format axis
    was handicapped against JPEG XL's by the decode, not the codec.
    Checked by: `tools/tests/contract-avif-scores-decode-exactly.test.ts`.

77. **WebKit blurs a window dragged to a fractional offset.** A dragged Luna
    window keeps its `translate()` after the drag, and WebKit's
    `PointerEvent.clientX` is a double, so a trackpad drag ended at offsets
    like `translate(127.297px, 176.617px)`. Measured 2026-10-17 in Search, a
    WKWebView browser, at 2x: on screen the whole window was resampled, and the
    Laplacian sharpness of its body text fell from 23.3 to 16.3 (title bar 24.7
    to 16.7). Whole and half-pixel offsets lost nothing, and dropping the
    wallpaper's `translateZ(0)` changed nothing. WebKit's own snapshots
    (`takeSnapshot`, Bun.WebView's `screenshot()`) paint the page crisp at the
    same offset, so only a capture of the real window (`screencapture -l`)
    shows it. `initDrag` in nav.js lands the window's corner on a device pixel
    through `onGrid`. The icon and accessory drags commit `left`/`top` on
    release, which WebKit snaps itself.
    Checked by: `tools/tests/contract-a-dragged-window-lands-on-a-device-pixel.test.ts`.

78. **The asset layer's `drop-trailing-slash` redirects with a 307.** The
    direction is right (`/about/` to `/about`) but the status is temporary,
    so a crawler keeps the slashed URL and comes back to it. Measured
    2026-10-17 on production: `/garage/`, `/lwe/` and every slashed page
    answered 307 while `cloudflare.config.ts` said 301, and `/coffee/` and
    `/serendipity/` skipped the redirect entirely, since their modules served
    their own root as a second 200. The route oracle had accepted
    `[301, 307, 308]` for `/garage/`, so it could not tell. Since 2026-11-14
    one `run_worker_first` row, `/*/` (`SLASHED_TWINS` in
    `src/worker/routes.ts`), sends every slashed path to the Worker, and
    `src/worker/dispatch.ts` `route()` 301s a slashed GET or HEAD before the
    prefix walk when its twin is a sitemap page or a Worker route; any other
    slashed miss still gets one 404. A new exact route ending in `/` answers ahead of that rule,
    so it must redirect on its own (`/images/` does). The route oracle
    (`bun run routes:check`) pins `status: 301` and the `location` for a
    Worker-rendered page, a static section page and a module root.
    Checked by: `tools/verify-routes.ts`.

79. **A walk that names a tree which still exists passes on zero files.**
    Invariant 8c in `tools/build.ts` walked `public/garage` and `public/lwe`
    from the 2026-08-18 split (#457) until 2026-10-17. Both directories exist
    (they hold `av2/`, `enc/` and `lean/` assets), so `readdir` succeeded,
    returned no `.html`, and the check inspected 0 of the 39 pages in
    `src/pages`. Invariant 10 read serendipity as `/\.js$/` from #523
    (2026-08-23), when its last `.js` became `.ts`, so it scanned 0 of 3
    files. A missing directory throws and fails the build; a wrong one passes
    silently while the summary line printed the registry's 74 entries. Give
    every walk-and-assert a floor on what it inspected, print the walked
    count, and register a control that breaks the path (gotcha 90). Gotcha 55 is the
    same split reaching `servedFiles()`.
    Checked by: `tools/build.ts`.

80. **A check that warns when it finds nothing compares nothing.** Build
    step 5 holds the taskbar floor in `luna.css`, the homepage and cal's
    templates to one value, because a copy that disagrees paints a different
    window height before luna lands. Its regex wanted `calc(100dvh - 30px)`.
    #1369 (2026-10-16) spelled two of the copies through a `--taskbar-h`
    token, so the regex matched none of the three, and every build printed
    "no taskbar-floor calc found" three times above "invariants ok". Nobody
    reads a warning on a green build. `tools/lib/taskbar-floor.ts` now
    resolves `var()` through each document's own custom properties and
    compares the flattened sums, a missing floor is a hard failure, and the
    summary line prints how many floors agreed. Gotcha 79 is the same blind
    instrument on a directory walk.
    Checked by: `tools/build.ts`, `tools/tests/contract-the-taskbar-floor-agrees-across-copies.test.ts`.

81. **A CPU step smaller than a route's spread fails later PRs, not its own.**
    #1386 (2026-10-17) gave a browser's 404 a Luna window, and
    `/this-page-does-not-exist` moved from a p50 of 7.36 ms over the 10 CPU
    runs before it to 8.96 ms over the 54 conclusive runs after. Its own run
    read 8.47 against a 10 ms ceiling and passed, because the route spreads
    about 11% between runs and earlier runs had read up to 8.93. The PRs
    after it paid: 16 of those 54 runs read over 10, among them #1397
    (comments only) and #1408 (a build check). The control can't absorb that
    spread. Scaled `/robots.txt` and the 404 correlated at r = 0.16 across
    those runs, and dividing by the control widened the spread (CV 10.7% to
    11.7%), so a control-relative gate would false-fail more. When a route
    fails on a PR that changed no Worker byte, read it across main's runs by
    time: the step sits at a merge. Re-fit the ceiling from 30 or more
    conclusive runs after it and record them in the row's `measured`. A
    ceiling 20% over the highest run still misses any step inside that
    headroom: at 14 ms the 404 passed a spin that added 3 ms and failed one
    that added 5 ms.
    Checked by: `tools/tests/contract-cpu-sweep-can-tell-slow-from-fast.test.ts`.

82. **Lightning CSS folds `animation-timeline` into a shorthand no engine
    parses.** With no `targets`, Lightning 1.33 turns `animation: x linear
    both; animation-timeline: view()` into `animation:linear both x view()`.
    CSS Animations 2 allows that, but Chrome 152 rejects it (`CSS.supports`
    answers false), and Lightning's own compat table gives Safari 26 and
    Firefox 150 the longhand. The browser drops the whole declaration
    silently, so all four scroll-driven demos on `/garage/scroll` and
    `/garage/horizon` shipped frozen on their first keyframe until
    2026-10-23. Write `animation-name`, `-timing-function` and `-fill-mode`
    as longhands beside `animation-timeline`; Lightning only folds a full
    shorthand. Two traps rode along: `scroll(root)` watched an `<html>` the
    window shell never scrolls, and `overflow: hidden` on a wrapper makes it
    the `nearest` scroll container (use `overflow: clip`).
    Checked by: `tools/lib/css-parse.ts`, `tools/tests/contract-animation-timeline-stays-a-longhand.test.ts`.

83. **An HTMLRewriter append to `<head>` writes nothing on a built page.**
    The minifier drops the optional `</head>`, and lol-html can't append to
    an element whose end tag never arrives, so `.on("head", { element(e) {
    e.append(...) } })` passes on a hand-written fixture and does nothing in
    production. The first cut of og:video shipped its tags that way and the
    built `/garage/encoding` carried none (route oracle, 2026-10-23). Anchor
    the insertion on an element that is always there and use `after` or
    `prepend`; `lib/og-video.ts` writes after `og:type`. A fixture for the
    rewriter has to be the minified shape, without `</head>`. Related: the
    asset layer ignores `Range` (a `bytes=0-99` on `/og/home.jpg` came back
    200 with all 105,441 bytes), so anything a player streams goes through
    the Worker.
    Checked by: `src/worker/tests/contract-og-video-plays-for-the-bots-that-play-it.test.ts`, `tools/verify-routes.ts`.

84. **libavif 1.3.x's avifenc mis-scales gray PNGs whenever depth or range
    changes.** 1.3.0 stopped routing gray PNGs through RGB, and its new gray
    branch in `avifImageRGBToYUV` stores the raw sample with no scaling or
    range mapping, so at `-d 10` an 8-bit 200 lands as 200 of 1023
    (libavif#2827, fixed by 0b65e2e in 1.4.0). Measured on 1.3.0-1ubuntu4:
    `-d 10` reads ~4x dark at 4:0:0 and 4:4:4 alike, a 16-bit gray PNG at
    `-d 8` clips to white (20000 becomes 255, not 78), and `-r limited`
    stores white as 255, not 235. Only 8-bit gray at 8 bits, full range, comes
    out right, which hides it in casual use. zenc
    hands libavif RGB triples and never takes that branch, so on 1.3.x its
    parity test fails with zenc the side that's right. Ubuntu 26.04 ships
    1.3.0-1ubuntu4 with no backport, and `ubuntu-latest` moved to it on
    2026-10-21. The Photos job now builds the libavif `config/tools.json`
    records, statically: a shared build installs a second `libavif.so.16`, and
    on 26.04 arm64 the loader cache lists the distro's first, so `avifenc
    --version` read 1.3.0 while `pkg-config` said 1.4.2. Measured in a 26.04
    container: stock fails the gray case (mdat 71 vs 52 bytes), static 1.4.2
    passes 39 of 39 with the 1.3.0 library still installed.
    Checked by: `tools/tests/contract-photos-ci-builds-the-recorded-libavif.test.ts`.

85. **An agent's four-hex `\u` escape reaches the disk as the raw character.**
    The guestbook's sanitizer was written on 2026-10-23 with four-hex escapes
    for U+202A to U+202E, and the file held the characters themselves: an
    unreadable regex, and five Trojan Source controls (CVE-2021-42574) that
    reorder what a reviewer sees. bun fmt was blamed first and kept every
    escape, on the pin (1.4.3-canary.20261021.1) and on 1.4.4-canary.1, in
    clean and badly formatted files alike. The decode happens before the tool
    runs: Write into a scratch file the format hook never touches, and a Bash
    `<<'EOF'` heredoc, both wrote raw é, NBSP, ZWSP and U+202E. U+2028 and
    U+2029 decode too, and at a line end they then vanish with any space
    before them. Escapes of `Cc` code points (C0, DEL, C1), a braced
    `\u{202E}` and a doubled backslash came through as typed, which is why the
    damage looks selective. Name the class by property
    (`/[\p{Cc}\p{Bidi_Control}]/gu`), or build the string with
    `String.fromCodePoint(0x202e)`; a braced escape also survives. The check
    scans every tracked and untracked text file, so it fires before `git add`.
    Checked by: `tools/tests/contract-no-source-file-carries-a-bidi-control.test.ts`.

86. **A custom property named in a template literal loses its colour in the
    build.** The build shortens every `--name` across the staged tree by
    find-and-replace (`tools/lib/mangle-custom-properties.ts`), so
    `--f-jxl:` becomes `--2u:`. A script that writes `var(--f-${fmt})` still
    asks for `--f-jxl` at runtime, nothing defines it any more, and the stroke
    or background falls back to nothing. The unbuilt page looks right, so a
    preview of `src/` cannot catch it. `/pixel-peeper`'s format ladder drew
    every curve colourless in its built page on 2026-10-23. Write each name
    out whole (a `{jxl:"var(--f-jxl)"}` map), which the rename rewrites like
    any other reference. A joined name breaks the same way. `nav.js` read
    `"--" + "taskbar-h"` from 2026-10-16 to 2026-12-26 and got nothing in
    every built page, so on a screen with a bottom inset a window could be
    dragged behind the taskbar and stay there. The build refuses `--name${`
    and `"--" +`, comments included, since the staged text can't tell a
    comment from a script.
    Checked by: `tools/tests/contract-mangle-refuses-template-built-names.test.ts`.


87. **Moving tests leaves stale timing entries behind.** Bun merges
    `--update-timings` into the timing file it read, including paths that no
    longer exist. After the contract suite moved into `tools/tests/`, the old
    rows remained and quietly stopped ordering those tests. Regenerate
    `config/test-timings.json` with `bun run test --update-timings --shard=1/1`
    when moving or deleting tests; one shard covers the entire suite and writes
    only the files it ran. Re-run the suite against the refreshed plan.
    Keep bare Bun discovery, the package scripts, and harness discovery on the
    same directory so each validation path still runs the complete suite.
    Checked by: `tools/tests/contract-test-discovery.test.ts`.

88. **A `local()` @font-face named after an installed font hides its Bold
    and Italic.** `design/tokens/fonts.css` declares "Tahoma", "Verdana" and
    the other house families as one regular face each, claiming weights 400
    to 700. Loaded, those rules replace the installed family, so the browser
    never sees Tahoma Bold or Verdana Italic. Measured 2026-10-29 in Chrome on
    macOS 27.2: bold Tahoma and bold-italic Trebuchet drew at regular weight
    (239.95 px against 276.84 px for the real bold), and Verdana italic was
    regular slanted by the browser. WebKit matched the real faces anyway, so
    a Safari check shows nothing wrong. `design/styles.css` imported it, which
    put regular-weight title bars in every design-skill prototype viewed in
    Chrome. The file stays as a reference; nothing loads it, and the
    typography.css stacks name the families directly.
    Checked by: `tools/tests/contract-design-fonts-stay-unloaded.test.ts`.

89. **Local dev serves gzip where production serves the brotli twin.** The
    local asset layer recompresses the types it deems compressible to whatever
    the client offered. A client that doesn't offer br (Node's fetch, a bare
    `curl`) gets gzip, so a byte or timing number read off `bun run dev`
    measures that gzip instead of the q11 twin production ships. Production
    passes origin brotli through untouched. Offer it explicitly
    (`-H 'accept-encoding: br'`) and confirm `content-encoding: br` before
    trusting a local number. Measured 2026-10-29: with the offer removed, 22
    of `routes:check`'s 25 br-pinned rows came back gzip; the other 3 are
    types the local layer leaves alone.
    Checked by: `tools/verify-routes.ts`.

90. **A guard proven once goes blind without anyone noticing.** `validate`
    proves on every push that each guard passes on a good tree. Whether it
    still fails on its defect was proven once, by hand, in the PR that added
    it, and 20 commit bodies record such a "Controls:" run that never ran
    again. Gotcha 79's walks read zero files for 55 and 60 days, and the
    taskbar floor compared nothing for a day. Re-run against the trees
    before #1390 and #1408 on 2026-10-29, `bun run controls` reads BLIND on
    all three. Writing 14 more that day found two live ones: gotcha 13's
    source walker had read security.ts's typed inits as Responses since
    #494 (70 days), and no check read the four deploy scripts outside
    infra.json. Register a guard's control as its own file in
    `tools/lib/controls/`, named for its id, with the words the guard
    prints, and run it before you call a check done. A
    control that plants a new file marks it intent-to-add, the way CI sees
    it, unless it sets `untracked` to prove the local case (gotcha 91).
    Checked by: `tools/tests/contract-controls-still-apply.test.ts`, `tools/controls.ts`.

91. **A git census can't see a file nobody has `git add`ed.** Bare
    `git ls-files` and `git grep` read the index, so an agent who adds a
    file and runs `bun run test` reads green on a defect CI fails on once
    the file is committed. On 2026-10-29 the gotcha 16 guard passed locally
    on a new `src/worker/lib/*.ts` importing `cloudflare:workers`, and
    #1410 hit the same trap. 21 scans in `tools/` read git that way; only
    the bidi scan saw untracked files. Collect files with `repoFiles()`
    from `tools/lib/repo-files.ts` (`--cached --others --exclude-standard`,
    so ignored trees stay out) or pass `git grep --untracked`. A scan that
    truly means the index takes a `tracked-only:` comment saying why.
    Checked by: `tools/tests/contract-git-scans-see-untracked-files.test.ts`, `tools/controls.ts`.

92. **An Intl object built at module scope is paid by every cold start.**
    Constructing an `Intl.Segmenter`, `DateTimeFormat` or any other Intl
    formatter loads ICU data. At module scope that cost runs when the isolate
    starts, for every route, not when the one request that needs it arrives.
    `guestbook.ts`'s `const GRAPHEMES = new Intl.Segmenter()` (#1481) was
    18.7 ms of self time in a 58 ms node startup of the bundle; built on
    first use, startup's median fell to 37.8 ms (15 interleaved runs each,
    2026-11-03). `wrangler check startup` read 37.3 ms in CI the same day.
    Build them on first use, `x ??= new Intl.…()`, the way `tui.ts`,
    `reading.ts` and `serendipity.ts` already did. A browser pays the same
    way, once per renderer process: the taskbar clock's `Intl.DateTimeFormat`
    in `nav.ts` cost the first page of a visit 8 to 17 ms in Chrome and 30 to
    53 ms under 4x CPU throttle (later pages in the tab, about 1 ms), and
    /restore's `toLocaleDateString`, which builds a formatter per call,
    ran 131 times before first paint (60 to 76 ms throttled; 40 once it ran
    per month, 2026-11-10). The clock is formatted by hand now and `nav.ts`
    may not touch Intl. `toLocaleString()` on a number is the same call:
    eight essay pages grouped digits with it at load, 36 to 58 ms throttled
    on a landing view, and group integers with a regex now.
    `bun run browser:check` counts every Intl call a page makes before the
    reader acts and allows only the ones `config/browser-budget.json` names.
    Checked by: `tools/tests/contract-no-intl-object-at-module-scope.test.ts`, `tools/check-browser.ts`.

93. **An Issues automation can exist and still send nowhere.** Workers
    Issues hands an issue to its automation, the automation names a
    Notifications policy, and the policy names the destination. A disabled
    automation, a disabled policy, an email-only policy or a generic webhook
    each pass a count of automations, and none of them fires the triage
    routine. A generic webhook can't anyway: the routine's `/fire` wants
    `Authorization: Bearer` and an `anthropic-beta` header, and a webhook
    sends its secret as `cf-webhook-auth`. The count was the only test until
    2026-11-03, and on 2026-10-30 the list read `[]` with 3 exception Issues
    stranded, so no Issue had ever reached GitHub. `observe:check` now walks
    automation, policy and webhook, and reads FIRED only on an enabled chain
    ending at a routine fire URL whose last delivery didn't fail. The
    routine's token is minted on claude.ai only, so the route is a
    dashboard step (docs/MAINTENANCE.md, "Route Workers Issues to GitHub"),
    and `bun run observe:check` reads it live from the workstation.
    Checked by: `tools/tests/contract-observe-check-verdicts.test.ts`, `tools/lib/observe-signals.ts`.

94. **djxl can't see progressive DC, so it reads `-p` as doing nothing.**
    A progressive-DC JPEG XL stores its 1:8 LF image as a small squeezed
    frame at the front, and Chrome and jxl-rs paint a whole blurry frame
    from its first 8 to 11 KB (0.05% of a 40 MP archive). djxl 0.12's
    `--allow_partial_files` can't render that frame, so it puts first paint
    at the full LF for every encode, `-p` or not. On 2026-10-17 that read
    "both paint at 12%" and nearly justified a non-progressive switch: in
    Chrome 155, Canary 158 and jxl-rs `jxl_cli` (identical byte for byte,
    3 HIFs), plain cjxl e7 and plain jixel first paint at 750 KB to 1.4 MB.
    jixel's own `progressive` flag only reorders AC and paints no earlier;
    `progressive_dc` is the part that matters. Measure paint with jxl-rs or
    a browser, never djxl, and judge jxl-rs by its pixels: `jxl_cli` 0.7.4
    `--allow-partial-files` exits 0 and writes an all-black frame before
    anything is decodable, so its exit code read plain cjxl as painting at
    5 KB (2026-11-04, XT508252). Counting non-black samples put it at 478 KB
    and `-p` at 4 KB. jixel-enc's cargo test
    `keeps_progressive_dc_on_and_progressive_ac_off` (run by `photos.yml`)
    fails if the setting is dropped.
    Checked by: `tools/photos/jixel-enc/src/main.rs`.

95. **A HIF archive's orientation and container both come from the eXIf
    chunk in sips's PNG.** `jixel-enc` writes the chunk's orientation into
    the codestream and passes the chunk to jixel's `with_exif`, whose
    `Exif` box makes the output a container. Lose the chunk and the
    archive decodes sideways, and exif-sooc refuses the bare codestream
    ("has no box to hold metadata"). png 0.17 wrote eXIf but never decoded
    it, so `jixel-enc` walked the chunks by hand until png 0.18 filled
    `Info::exif_metadata`. On XT509488 (Rotate 270 CW, 2026-11-10) both
    reads gave a byte-identical 3,369,960-byte archive. On XT500132
    (2026-10-17) the oriented encode differs from the scored one by 7 to
    15 bytes, under hif-archive.ts's 256-byte check. Its cargo tests
    `png_decodes_the_exif_chunk` and
    `exif_makes_a_container_with_a_raw_exif_box` run in `photos.yml`.
    Checked by: `tools/photos/jixel-enc/src/main.rs`.

96. **A preview version writes production's Analytics Engine, and Workers
    Logs never sees it.** Every version keeps its preview URL, the Workers
    Builds bot posts each one in this public repo's PR comments, and a
    preview runs production's bindings (lib/preview.ts). ClaudeBot crawled
    early-October previews on 2026-11-02 and 11-04 and wrote 2,082 404 rows
    to `aadhar_misses` for /images/full keys that production 301s. Zone
    analytics can't see a workers.dev host, and Workers Logs held no
    workers.dev request in 7 days. A tagged GET to `b945bb91`'s preview
    (2026-11-07 13:36Z) reached the ledger within a minute and was still
    missing from Workers Logs 5 minutes later. So a dataset counts
    production only when its rows say so: `aadhar_misses` carries the
    hostname as blob5, and old versions write none, so `blob5 = 'aadhar.sh'`
    drops them as well.
    Checked by: `src/worker/tests/contract-a-404-says-where-the-pages-are.test.ts`.

97. **A flex row with a text input, or a wide `<pre>` or table, scrolls the
    whole window sideways on a phone.** An `<input>` keeps its 20-character
    intrinsic width as a flex item unless it has `min-width: 0`, a `<pre>`
    is as wide as its longest line unless it scrolls itself, and a
    `nowrap` table cell holds its column open. The window's scroller
    (`main.content`) then grows past its box, the page drags left and right,
    and whatever is past the edge sits off screen. On 2026-11-10 six pages
    did at 360px: /search and /run (the submit button 52px and 39px out),
    /lens (the view switcher, 9px), and /garage/pqc, /garage/compression and
    /garage/blueprint (289px, 295px and 174px of code and table). No check
    saw it, because the window clips its scroller and the document itself
    never overflows. `prose.css` now scrolls every prose `<pre>` on its own.
    A local check also has the wrong data: /around and /ledger passed with
    empty tables and scrolled at 390px in production, 103px and 3px out, once
    real rows widened them, so a data table scrolls in its own box.
    `bun run browser:check` opens every manifest page in Chrome at 320, 360
    and 390px, plants a 600px block first to prove it can fail, and takes
    `--base https://aadhar.sh` to read the deployment, which
    `production-browser.yml` does every night, since the rows change without
    a deploy.
    Checked by: `tools/check-browser.ts`.

98. **A script that builds what the reader is looking at moves the page
    after it is painted.** A generated page's `pageJs` runs at the end of
    the document, an island swaps its placeholder when a fetch lands, and a
    page drawn from data sizes itself when the data arrives. Each one runs
    after first paint on a slow device, and everything below it jumps. On
    2026-11-10, under 4x CPU throttle: /garage/hidden-flags 0.091,
    /garage/useragent 0.049, /coffee 0.05 and /garage/round-trip 0.086 (0.192
    at 390px in production). None showed on a fast machine, where the script
    wins the race with paint. The fixes are the same three every time: put
    the script straight after the markup it fills, give a region filled
    later a fixed size, or draw it on the server. `bun run browser:check`
    reads cumulative layout shift on every page at 1280 and 390px under the
    same throttle, and pushes a 300px block into /search first to prove it
    can fail. `config/browser-budget.json` holds the exceptions with their
    reasons.
    Checked by: `tools/check-browser.ts`.

99. **An inline event handler in markup parsed on load logs a CSP error on
    every visit, wherever it is parsed.** Chrome 157 reports a
    `script-src-attr` violation the moment a parser sets an `on*` attribute,
    before anything could run it: in a live element, an inert
    `createHTMLDocument("")`, a `<template>`, `DOMParser`, `setHTML()` and
    `Document.parseHTML()` each reported one, and the same markup without the
    handler reported none (2026-11-13). /garage/horizon's Sanitizer demo
    parsed its default `<img src=x onerror=alert(1)>` on load, so every visit
    logged 2 violations; moving the parse into an inert document had stopped
    the `alert(1)` but not the errors. A hash in `script-src` can't cover
    them, since hashes never apply to handlers. A demo that parses hostile
    markup waits for the reader's click. `bun run browser:check` reads every
    `securitypolicyviolation` while each page loads, and parses an inline
    `onclick` into /search first to prove it can fail.
    Checked by: `tools/check-browser.ts`.

100. **A header the Worker stamps per request freezes inside Workers Cache.**
    Workers Cache answers a cacheable GET before the Worker runs, and it
    stores the route's whole response, headers included. So a marker like
    `x-photo-cache: miss` describes the one request that filled the front
    tier and repeats on every HIT until eviction. On 2026-10-24, 4 of 13
    sampled `/images/full/` originals answered `miss` out of
    `cf-cache-status: HIT` at age 500+ s, and /garage/ranges shipped a wrong
    draft that read it. `cf-cache-status` doesn't separate the tiers either:
    a `caches.default` hit inside the Worker also reports `HIT` with an `age`
    (2026-11-14). The photo route now stamps its marker only when
    `shouldUseWorkersCache` refuses the request, so audit the inner tier with
    a query string (`?probe=1`), which skips the front tier and keeps the same
    Cache API key.
    Checked by: `src/worker/tests/contract-photo-jxl-originals.test.ts`.

101. **Every PNG djxl writes carries gAMA and cHRM, so a scorer that refuses
    those chunks refuses all of hif-archive.ts.** photo-metrics decodes
    every PNG as plain sRGB, while libjxl's `ssimulacra2` and
    `butteraugli_main` honour the file's colour chunks, so photo-metrics
    refuses the ones that would split them. The obvious list (iCCP, cICP,
    gAMA, cHRM) is wrong: djxl 0.13.0 tags every decode with sRGB (intent
    1), gAMA 45455 and cHRM, and sips and ImageIO write a bare sRGB. libjxl
    lets sRGB outrank gAMA and cHRM whatever their values. On 2026-11-14,
    same pixels with only the tag spliced in, sRGB alone or beside any
    gAMA and cHRM scored exactly as untagged, and gAMA alone moved
    libjxl's ssimulacra2 by 4.15 to 6.08. So the rule is: refuse iCCP and
    cICP always, gAMA and cHRM only without sRGB. The crate's cargo tests
    `scores_srgb_tags_exactly_as_untagged` and
    `refuses_a_colour_chunk_libjxl_would_honour` run in `validate`.
    Checked by: `tools/photos/photo-metrics/src/main.rs`.

102. **Under Playwright's `isMobile`, Chrome stamps an input at load and
    marks every layout shift in the next 500 ms `hadRecentInput`, so a
    reading that skips those reads 0 on a phone.**
    browser:check skipped input-driven shifts the way CLS does, and its
    phone load used `isMobile: true`. On 2026-11-16 a 300px block pushed in
    above /search's content read 0.0696 with `hadRecentInput: true` at
    390px, and 0.025 with it false at 1280px; `hasTouch` alone left it
    false. The shift plant only ran at 1280px, so the 390px reading had read
    0 on every page since 2026-11-10 and nothing said so. The harness sends
    no input, so it counts every shift, and `controls()` plants a shift in
    each viewport the run reads. The flag is a window, not a property of
    phones: on 2026-12-19 `lastInputTime` read within 5 ms of
    `loadEventEnd`, and a shift 600 ms after load came back unflagged
    (gotcha 143).
    Checked by: `tools/check-browser.ts`.

103. **`content-visibility: auto` paints its placeholder size first, and
    its paint containment hides what overflows.** `.msg` in
    `src/styles/lwe-base.css` carried it with `contain-intrinsic-size: auto
    90px`. On 2026-11-16, under 4x CPU throttle at 390px, Chrome's first
    frame drew every message at 90px, messages in view included, and the
    next laid out their real heights: /lwe/knots read 0.050, /lwe/smoothing
    0.064. With it removed, /lwe/vigenere scrolled sideways at 320 to 390px,
    because the containment had been clipping a 40-letter `<code>` key out
    of sight rather than wrapping it. It bought nothing measurable: /lwe/dac,
    7,138px of messages, read first paint 252 vs 256 ms and style plus
    layout 216.6 vs 215.4 ms with and without, 10 loads each.
    Checked by: `tools/check-browser.ts`.

104. **`bun lint` reads an oxlint or ESLint config from any directory above
    the repo, and one there rules bunfig.toml's `[lint]`.** The search runs
    to the filesystem root, past `.git`, on purpose (oven-sh/bun#49225). A
    worktree under `.claude/worktrees/` sits inside the main checkout, which
    has an `.oxlintrc.json` whenever its branch predates 2026-11-17. On that
    day, with the rules moved into `[lint]`, every nested worktree's lint
    refused to run: oxlint's schema rejected `[lint]`'s Bun-only options and
    the error named the main checkout's file (oven-sh/bun#49224). An empty
    `.oxlintrc.json` or `eslint.config.js` in the repo doesn't stop the
    search, and `configLookup = false` lints 0 files and exits 0. `flavor =
    "eslint"` under `[lint]` ignores oxlint configs and kept the same 28
    findings; an `eslint.config.js` above still applies. The lint script
    runs `tools/check-bun-lint.ts` first, which fails unless `bun lint
    --doctor` reads bunfig.toml alone; the controls
    `lint-reads-an-eslint-config` and `lint-flavor-key-dropped` plant both
    defects.
    Checked by: `tools/check-bun-lint.ts`.

105. **A test beside its module is suite code, and everything that walks `src/`
    for the program has to skip it.** Since 2026-11-18, a test covering one
    `src/` directory lives in that directory's `tests/`. The first build of
    that layout staged 5 client tests into `.build/public/` as
    `/garage/tests/*.test.js` with Brotli twins, because the served tree
    transpiles every `.ts` under `src/client/`. 9 contract tests that scan
    "every Worker module" (gotcha 16's `cloudflare:workers` check, the
    encodeBody walk, the lazy-import census) failed on fixtures the moved
    tests quote. `inTestsDir` in `tools/lib/test-roots.ts` is the one
    definition: the served tree, the build's source walkers, the Worker
    staging, the typecheck's program split and each scanner use it. A new
    walker over `src/` needs it too; the control
    `served-tree-takes-in-client-tests` plants the served-tree half.
    Checked by: `tools/tests/contract-tests-live-beside-what-they-cover.test.ts`.

106. **The speculation ledger never sees a speculation that Workers Cache
    answers.** `countSpeculativeLoad` runs in the dispatcher, and a cache hit
    returns before the dispatcher runs. `Sec-Purpose` doesn't bail a request
    out of the cache, so every speculation of a `CACHEABLE_PATHS` path (`/`,
    `/writing`, `/about` and 26 more) or a `/writing/` post counts only on a
    miss. The activation beacon goes to `/ledger/prefetch`, which is never
    cached, so it counts every activation. On a cacheable page `rate` reads
    high; read it as an upper bound. The `reached` split counts activations
    alone and carries no bias. Measured on production 2026-11-19: a prerender
    request to `/writing` came back `cf-cache-status: HIT` with no Worker log
    line and no ledger row, while one to `/garage/ranges`, which isn't
    cacheable, wrote its row within a second.
    The check fails once a speculation stops riding Workers Cache, and this
    entry can retire then.
    Checked by: `src/worker/tests/contract-the-speculation-ledger.test.ts`.

107. **The CPU sweep charges a route for node's platform code.** Each sample
    is a fresh node process, and node implements `crypto.subtle` and body
    streams in JS it loads and compiles per isolate, where workerd binds them
    natively. #1746 put every POST body through `getReader()` and a SHA-256
    (`readResponseCapped`), and from 2026-11-20 `POST /mcp search_site` read
    14 to 22 ms against 9 to 12 before, failing 20 runs in a day on all three
    CI models. The sweep now warms both in the timed isolate before timing,
    as it does ICU (in a throwaway one, since ICU is per process), and
    `--cold-platform` skips that, as the control. A warm-up also moves GC:
    every byte allocated before the timed request decides whether a
    scavenge lands inside it, and on CI three warm-up passes took
    `/photos/query.json` from 13.9 to 17.4 ms. So the sample runs a minor
    GC right before timing, as a fresh workerd isolate starts near empty.
    A route that reaches another node-only lazy path pays it the same way:
    compare its reading under node against workerd before trusting a jump.
    Checked by: `tools/tests/contract-cpu-sweep-can-tell-slow-from-fast.test.ts`.
108. **A check that stops when the page has loaded has read none of what
    the page does.** `browser:check` reads 77 pages while they load; 44 of
    them carry about 880 controls between them (sliders, filters, pickers,
    demo buttons), and until 2026-11-20 nothing had operated one. `bun run
    act:check` presses, slides, picks and types into each at 390px and reads
    four things after: a thrown error, a press that caused nothing, one
    task over 300 ms under 4x CPU throttle, a page left wider than the
    phone. The first sweeps flagged 132 controls and then none: 519
    operated, no error, no page widened, and nothing dead or slow that was
    not built to be. Everything it flagged was the instrument, and each
    fix is a rule it keeps: scroll a control to mid-screen and wait
    before pressing it, since a lazy demo starts only when it nears the
    screen and a `content-visibility` section moves the control as it
    lands; close whatever the last press opened; give a press that has
    caused nothing a second look 750 ms later; and call only a BUTTON dead,
    since a field, slider, select or radio holds its value whether or not a
    script answers; leave the shell's own DOM changes out, which made the
    inert plant read alive in 1 run of 7; and make a slow press repeat on a
    fresh page, since /garage/horizon's "Pop out" read 338 ms once and 136
    to 187 ms in six presses alone. It plants four buttons in /search first (one throws, one
    is inert, one spins 400 ms, one widens the page), and
    `config/interaction-budget.json` holds the buttons that are inert or
    slow on purpose. It runs against the local Worker only: it presses
    everything, and a deployment has real writes behind some of it.
    Checked by: `tools/check-interactions.ts`.

109. **Chrome at 390px is not an iPhone.** Every phone reading
    `browser:check` took until 2026-11-20 came from Chrome with a narrow
    window, and every browser on an iPhone runs WebKit. WebKit draws text,
    emoji and `<select>`s at other widths: 15 pages that passed in Chrome
    scrolled sideways in WebKit at 320px (13 /lwe pages by 11px, on one
    `nowrap` button labelled with an emoji; /access by 19px, on a select as
    wide as its longest option; /garage/compression by 17px). `--engine
    webkit` reads the phone widths there, in CI and in the nightly
    production sweep. Three traps on the way: WebKit applies
    `upgrade-insecure-requests` to http://127.0.0.1 where Chrome exempts
    loopback, so every stylesheet failed a TLS handshake and the first
    sweep read 77 UNSTYLED pages as 255 sideways scrolls, which is why the
    check now refuses a control page whose taskbar is not `position:
    fixed`; WebKit on Linux honours `::-webkit-scrollbar` where iOS
    overlays, which read 16px of overflow no phone has; and WebKit has no
    layout-shift entries and reports an inline handler's CSP violation only
    when it fires, so those two readings are named as NOT READ there rather
    than passed. Its fonts are still Linux's, so a pass is the conservative
    reading here too.
    Checked by: `tools/check-browser.ts`.

110. **A control can work for a mouse and not exist for a keyboard or a
    screen reader, and reading that from a script goes wrong three ways.**
    `act:check` asks of every control whether Chrome's accessibility tree
    names it, whether Tab can land on it, whether landing there draws
    anything, and, for a control that is not a native one, whether Enter or
    Space works it. All 519 controls passed on 2026-11-21, after three
    wrong readings on the way. A scripted `focus()` after a press draws no
    ring, since `:focus-visible` follows the last input: 406 of 519 read
    ringless until the check forced the pseudo-class through the DevTools
    protocol and compared what was drawn. A `content-visibility` section
    that has not been scrolled to has no accessibility nodes: 27 buttons
    with plain text labels on /garage/horizon read nameless from the top of
    the page. And a modal the last press opened makes the rest of the page
    inert, which reads as no name and no focus. So it scrolls to a control,
    closes what is open, then reads. Parsing a name out of an ARIA
    snapshot's YAML also failed, on every label holding a colon or an
    apostrophe; the tree's own `name.value` does not. Four planted controls
    prove each reading can fail, and three plain ones prove it can pass.
    Checked by: `tools/check-interactions.ts`.

111. **A helper every test imports makes its imports an input of every
    test, and a directory listing is an input only of its names.** Traced
    selection (`tools/test-inputs.ts`) reruns a test file when the diff
    touches a path its trace opened, and bun opens every module a test
    loads. Until 2026-11-22 `tools/tests/contract-shared.ts` re-exported 107
    Worker and tool names beside `test` and `assert`, and all 263 tests that
    import it loaded the Worker. It now imports node builtins and nothing
    from the repo: a test imports a Worker name from the module that owns
    it, and a shared helper that needs a repo module gets its own file
    (`contract-config.ts`, `contract-terminal.ts`). That alone moved
    nothing, because `bun test`'s discovery walk lists all 306 directories
    for every file, and `select` matched any changed path against a listed
    directory. A listing returns names, so it now matches only paths the
    change adds, removes or renames. Replayed over the 40 merges to
    39715522: 11,949 of 12,240 file runs before, 7,742 of 12,280 after; a
    one-file edit to a route handler selects 45 to 158 files (median 49)
    where it selected 306. The floor under a handler is real: 31
    whole-tree scanners read every Worker file as text, 11 tests read the
    build, and 7 always run. The control
    `contract-shared-imports-a-worker-module` plants a re-export.
    Checked by: `tools/tests/contract-the-shared-test-helpers-import-nothing-from-the-repo.test.ts`, `tools/tests/contract-test-inputs-select-what-a-diff-can-reach.test.ts`.
112. **A precompressed body is not what ships if a zone feature rewrites
    HTML.** Cloudflare Fonts decodes an encoded response to look for
    Google Fonts links, then re-encodes at the edge's own level and drops
    the ETag. Rocket Loader, Automatic HTTPS Rewrites, Email Obfuscation,
    Polish, JavaScript detections and RUM are on the same decompress list. Nothing on this
    site's pages matches what they rewrite, so the bytes come back
    identical and only the encoding changes, which is why it hid behind
    `encodeBody: "manual"` (gotcha 13) doing its job in the Worker. On
    2026-11-22 every built page with a q11 twin shipped 15 to 20% over it
    (/garage/horizon 138,635 B against 113,173 B) with no validator
    until Fonts went off at 03:09 UTC,
    while the same version's workers.dev preview served the twin
    exactly. dcz deltas pass through, because the edge cannot decode
    them. Compare a page against its preview rather than against a local
    q11, since the preview runs the same Worker without the zone. A
    `-br` etag on `/` is the cheap tell: only the twin path mints one, and the edge check `html-twin-reaches-the-wire` (`bun run infra:check`) reads it.
    Checked by: `config/infra.json`, `tools/tests/contract-infra-check-compares-declared-against-observed.test.ts`.
113. **A built page ships short class names, so a check that greps one for an
    authored class finds nothing.** Build step 5e renames 1,121 of the site's
    1,724 class names across the staged tree (`tools/lib/class-names.ts`,
    through spokeshave's census). `.window` stays `.window` only because
    the census couldn't rule it out. `.title-bar` ships as a one- or
    two-letter name. On 2026-11-22 two contract tests and two route-oracle
    markers matched `axp-address`, `axp-here`, `xp-day-label` and
    `tool-out` in built output, and all four failed on the first renamed
    build. The build writes its map to `.build/class-names.json`, outside
    the served tree. A check reading built pages, the built Worker's
    responses or `/a/` assets looks a class up there first. A readable
    `.src.*` twin keeps the authored names. A check that greps built output
    for any other class name also needs a floor, the way the Explorer-chrome
    test counts its matches, or it passes on zero. A build step after 5e
    asks `servedClass`, and a browser tool that can't read the map names
    its classes in `TOOLING_RESERVED` (`tools/lib/class-names.ts`), which
    the rename leaves alone. The Explorer-chrome test's floor fails when
    its lookup is dropped, and the route oracle's `/dict` and
    `/coffee/slots.html` markers fail the same way.
    Checked by: `src/worker/lib/tests/contract-explorer-chrome-escapes-a-heading-once.test.ts`, `tools/verify-routes.ts`.

114. **In Workers Logs, a request's `accept-encoding` header is the edge's,
    so every visitor seems to refuse dcz.** The Worker sees Accept-Encoding
    after Cloudflare rewrites it (`src/worker/lib/assets.ts`, "A WORKER
    CANNOT NEGOTIATE COMPRESSION"), and the log records that copy: in the week to
    2026-11-22, no document row carried `dcz` there, while 109
    of the same 474 rows carried the client's own `dcz` in
    `cf.clientAcceptEncoding`. A traffic weight built on the header says no
    visitor ever takes a dictionary delta. Read `cf.clientAcceptEncoding`,
    and read `available-dictionary` beside it, since Chromium offers dcz only
    with a dictionary to name. Two more traps sit in the same rows: the logs
    are head-sampled (each row has `sampleInterval` 10, so weight by it,
    never count rows), and of the 109 rows that held a dictionary that week,
    93 were headless tools (browser:check, runtime-dcz-probe, curl), so a
    dictionary is no proof of a person.
    Checked by: `tools/tests/contract-user-bytes-prices-a-visit-by-what-the-visitor-holds.test.ts`.
115. **A Bun worker whose module statically imports a top-level `await` drops
    a message posted while that await settles.** Build step 5e proves its class
    rename on a worker thread (`tools/lib/class-names-proof.ts`). The first
    version imported `spokeshave/classes` at the top, and that module awaits
    terser's files when it loads. A static import holds the worker's body
    until the await settles, and the event loop runs in the meantime, so the
    job the build posted was delivered with no `onmessage` set and was
    dropped. No error, no close event: the proof never answered, and a
    script waiting on it exited without printing. The handler is now set
    first and imports the census inside it, and `proveRename` fails after 60
    s with no answer rather than waiting forever. A worker that loads
    anything asynchronous sets its handler before it loads.
    Checked by: `tools/tests/contract-class-names-keep-page-edits-out-of-the-shell.test.ts`.
116. **A readable twin keeps authored class names while its critical sheet
    carries renamed selectors.** Deriving the twin's subset from its own
    markup drops rules the served page keeps. CSS extraction exposed this on
    2026-11-23 when `/lwe` first fit the non-blocking CSS budget: its served
    document was 54,742 characters against a 54,610-character readable twin,
    and the performance gate refused it. Match the served markup for both
    derivations while preserving the twin's authored names. The served page
    remains the source of truth for which critical rules apply.
    Checked by: `tools/tests/contract-a-non-blocking-page-paints-from-a-subset-of-luna.test.ts`.
117. **A control must supply the input its plant depends on.** Once `/search`
    qualified for non-blocking CSS, holding its stylesheets no longer delayed
    first paint, and the paint comparison correctly reported a blind control.
    The control now serves a dedicated fixture with one blocking stylesheet;
    real-page measurements still use their own markup. A serving control also
    needs its own input: the WASM mutation previously passed without a build
    because its only serving test skipped with the build-output test.
    Checked by: `tools/paint-diff.ts`, `src/worker/tests/contract-static-text-assets-ship-their-q11-twin.test.ts`.
118. **Anything that stops the parser in the body holds first paint.** #1591
    linked `quiz.css` between two blocks of a long page, so Chrome painted the
    first screen while the parser waited for the sheet. On 2026-11-24 CI read
    Access and Developers 116 and 56 ms slower without it. #1789 then added
    `DESKTOP_HOLD` (gotcha 136) on 2026-12-07, which keeps the first frame back
    until `#axp-icons`, after the window, has parsed. From then on the pause
    delayed the frame it was added to release. On 2026-12-26, with only that
    sheet held back, the 36 pages that had it painted nothing until it came,
    and painted without it once the link was gone. The pause is out, and build
    step 5f refuses a page whose body links a stylesheet or a synchronous
    script before the hold lifts.
    Checked by: `src/worker/tests/contract-the-shell-holds-its-first-frame.test.ts`.
119. **A gate's failure detail keeps the end of stdout, not the error.** The
    canary gates joined stderr, then stdout, and kept the last lines, so a
    tool that prints a banner to stdout after failing hid its own error.
    wrangler does: from 2026-11-16 to 2026-11-23 every red wrangler canary,
    and issue #1718, gave `⛅️ wrangler 4.16x.0 (main)` as the reason, while
    stderr said `Invalid discriminator value ... at worker.env.ANALYTICS.type`.
    The pin sat a week behind (#1847). `tools/lib/output-tail.ts` now owns the
    tail for both canaries: stderr's last visible lines, stdout only when
    stderr is empty.
    Checked by: `tools/tests/contract-a-failed-gate-reports-the-error-not-the-banner.test.ts`.
120. **A dictionary delta needs the full advertised digest, including on a cache miss.**
    Delta filenames once used only the first 16 hex digits of the SHA-256. Two
    request headers can share those digits while naming different dictionaries,
    so the second request selected a frame its browser could not decode. Delta
    names now use all 64 digits; committed page snapshot names stay at 16. A
    Brotli fallback also varies on `Available-Dictionary`, and a fallback for
    an advertised hash sends `CDN-Cache-Control: no-store` so arbitrary hashes
    do not each store a duplicate response at the edge. Browser cache policy
    stays unchanged. Empty or already-encoded asset-layer deltas fall back too.
    Checked by: `src/worker/lib/tests/contract-dictionary-names-agree-between-build-and-worker.test.ts`, `src/worker/lib/tests/contract-dictionary-fallbacks-keep-caches-safe.test.ts`.
121. **Oxc reads the source type from the filename, and `module: false` does not override it.**
    oxc-minify 0.160.0 parses a module when `module` is true and otherwise
    asks the filename, and a name without a JS extension falls back to a
    module (`napi/minify/src/lib.rs`, `SourceType::default()`). The inline
    label `public/x.html inline <script>` has none, so from the start of step
    7b's Oxc pass every inline script parsed as a strict module: block-level
    functions lost Annex B hoisting, the mangler gave a block function the
    name of an outer var, and in the browser the hoisted function overwrote
    it. /lwe/fuse's "flash this build" threw `e.appendChild is not a function`
    on 2026-11-27. Unread top-level vars were also deleted, since a module's
    are private. `minifyJavaScript` now ends any other name in `.js`, which
    Oxc parses as a script unless the source has `import` or `export`.
    That guess runs the other way for `<script type="module">`, so step 7b
    passes `module: true` from the tag instead of leaving it to Oxc.
    act:check missed it: it moved the slider to 0 before pressing flash, and
    flash returns early below the floor without calling `draw()` (gotcha 142).
    Checked by: `tools/tests/contract-inline-scripts-minify-as-classic-scripts.test.ts`.
122. **A plant read after another plant can't see what only the first press
    does.** nav.ts brings a window to the front on any press inside it that
    isn't already on top, by writing its inline `z-index`. The window carries
    no `axp-` name, so act:check counted that write as the first pressed
    control's effect, and a dead first button read alive on every page. The
    planted inert button never met it, because the planted thrower was
    pressed before it and took the raise. A button planted first in
    `/lwe/knots` read alive in 3 of 3 runs, credited with `attr:style` on
    `div.window`. The observer now skips a window's style change when only
    its `z-index` moved, and the inert plant is pressed first.
    Checked by: `tools/check-interactions.ts`.
123. **A minify differential across two picks needs `--classes` on every record.**
    Build step 5e mints class names from the shipped scripts, so a changed
    pick renames classes on every page. A plain `record` keeps the served
    names, and on 2026-11-28 the nav-run.js re-pick read as 80 of 80 pages
    differing, each at a renamed class, while `--classes` records read 4 of
    80, none from the pick. The noise controls can't mask it, since every
    picks-off record agrees on the old names. `record` now writes
    `record.meta` (the flag and a digest of `.build/class-names.json`), and
    `diff` refuses records whose class maps differ unless all used `--classes`.
    Checked by: `tools/tests/contract-a-minify-diff-refuses-plain-records-across-class-maps.test.ts`.
124. **`bun test`'s own discovery walk is in every test's trace.** Traced
    selection records what each test process touched, and before `bun test`
    opens the file it was given, its main thread lists the repo looking for
    test files: 200 directory listings on 2026-12-02, the same 86 directories
    for every one of 338 entries. Gotcha 111 stopped an edit in place from
    matching a listing, but a file added or removed anywhere in those 86
    still selected the whole suite, and every dictionary roll adds hashed
    files under `src/dict`. `accesses()` now marks a listing the
    first process makes before it opens the test file, and `entry()` drops
    it. A new test file still runs, as one missing from the map. A test that
    lists a directory itself does so after that open, and keeps it:
    `contract-long-pages-fold-below-the-screen` lists `src/pages/garage` and
    `src/pages/lwe`, both also in the walk, which is why subtracting what
    every test shares would have been wrong. Replayed over the 242 merges
    from 2026-11-18 to 12-02 against a trace of each rule: 54,608 of 81,796
    file runs before (66.8%, median 338 a merge, 146 merges over 300),
    35,065 after (42.9%, median 70, 68 over 300). The control
    `test-inputs-keeps-the-discovery-walk` plants the old `entry()`.
    `test-inputs-drops-a-tests-own-listing` plants the unsafe direction: a
    startup that never ends, which drops a test's own listing with the walk.
    Checked by: `tools/tests/contract-test-inputs-select-what-a-diff-can-reach.test.ts`.
125. **A page drawn from strangers' text is read empty locally, and unbroken
    text spills out of a box without moving it.** The local harness starts
    with empty D1, so `browser:check` read /guestbook's empty state and never
    opened a Serendipity event page. Seeded with worst-case rows on
    2026-12-02, all four seeded pages scrolled sideways at 320, 360 and 390px:
    a 60-character guestbook name in a flex row and a 280-character note
    (/guestbook 1522px wide in a 288px box), and on every event page a
    contributor badge, an attendee name and a 136-character event title (up
    to 1545px). The reading said "no leaf found" for most of them, because a
    box that can't wrap its text keeps its width and lets the text overflow,
    so no element's box sticks out. Visitor text now carries
    `overflow-wrap: anywhere` on its container, `tools/lib/worst-case.ts`
    seeds the stores before every local sweep (the guestbook through its own
    POST route), and the reading names an element whose text spills. Two
    limits: an element that clips on purpose (`.sub`'s ellipsis) is skipped,
    and a header can't carry non-Latin-1 text, so the user agent stays ASCII.
    The `guestbook-entry-text-unwrapped` control plants the unwrapped note.
    Checked by: `tools/check-browser.ts`.
126. **`bun test` reads its own config in every test's trace.** Before it
    opens the file it was given, `bun test`'s main thread reads
    `bunfig.toml`, `package.json` and `tsconfig.json` (traced 2026-12-03),
    so all 338 entries read all three, and a new `[lint]` rule or a new
    script selected the whole suite. On main from 2026-10-18 to 12-02,
    `package.json` moved in 97 of 549 merges and `bunfig.toml` in 22.
    `accesses()` now marks everything the first process touches before that
    open as `startup`, and `entry()` drops the startup reads of `RUNNER`.
    `select()` then runs everything for a `RUNNER` change only when
    `inertConfig()` can't show the runner is blind to it: in `bunfig.toml`
    a change outside `[lint*]` and `[fmt]`, in `package.json` the test
    script or any key besides scripts, comments, the description and
    dependency specs (whose names join the change's packages), and any
    `tsconfig.json` change. 93 of those 97 and 18 of those 22 were inert.
    A test that reads one itself, or a `bun` it spawns, still selects on
    it: 49 entries read `package.json` after startup. Replayed over the 262
    merges from 2026-11-18 to 12-03 against a local trace: 39,998 of 88,556
    file runs before (45.2%, 77 merges over 300), 28,827 after (32.6%, 29
    over 300). The controls `test-inputs-keeps-the-runner-config-read` and
    `test-inputs-skips-a-runner-config-change` plant each half.
    Checked by: `tools/tests/contract-test-inputs-select-what-a-diff-can-reach.test.ts`.
127. **strace can print a child's `execve` before its parent's `clone`
    returns.** `accesses()` placed each `git` call by its cwd map, and a child
    the map hadn't met yet got the starting directory, which is this repo.
    So a fixture repo's `git add` or `git rev-parse` read as a git call
    here, and its test as always-run: `contract-conflict-triage-sees-what-github-cannot`
    in every map (123 of its 251 git calls on 2026-12-04), and
    `contract-remote-photo-workflow` in 6 of 8 traces under load. Those two
    are 10.3 s of the suite's 72.7 s in `config/test-timings.json`, and
    every PR ran them. `execve` prints no directory, but the loader's first
    `openat(AT_FDCWD<dir>, ...)` does, before git's own `-C` chdir; a git
    call now waits for that line, and the cwd map follows every
    `AT_FDCWD<dir>` a process prints. Placing at the `execve`'s return alone
    still misplaced 2 of the 8, whose whole `execve` printed ahead of the
    clone. The control `test-inputs-places-git-by-the-cwd-map` drops the
    kernel's placement.
    Checked by: `tools/tests/contract-test-inputs-select-what-a-diff-can-reach.test.ts`.

128. **Minifying the bundle leaves two source maps, and logs need one.** The
    build bundles the Worker itself (Bun.build, then oxc). Bun's map takes the
    bundle to the modules and oxc's takes the minified file to the bundle, so
    `composeSourceMaps` in `tools/lib/worker-bundle.ts` joins them, and a
    token it can't place is dropped rather than guessed. Uploading either map
    alone deploys green and points every Workers Logs frame at the wrong code.
    `tools/lib/build-output.ts` lists the joined map in the Build Output
    manifest, and cf 1.4.0 uploads it from there whether or not the file ends
    in `//# sourceMappingURL=` (measured 2026-12-26). Keep the comment:
    whether Workers Logs reads it wasn't checked.
    Checked by: `tools/tests/contract-the-worker-bundle-composes-its-maps.test.ts`.

129. **Identical documents don't mean identical serving.** paint:diff read
    no changed page in 54 of its 60 runs before 2026-12-06 and still spent
    a median 258 s in Chrome on its controls and placebo pages. The
    placebos are there because a document hash can't see Worker time, Early
    Hints or what a page fetches after load, so skipping on "no document
    changed" would blind them. The skip in `tools/paint-diff.ts` instead
    hashes everything the boot reads (`SERVED` in
    `tools/lib/changed-pages.ts`): the Worker bundle, its staged sources and the assets
    under `.build/`, the site config, the Counter and `bun.lock`. No staged
    import leaves `.build/`, and the build stamps no commit or time into it.
    If `workerd-boot.ts` starts reading another path, add it to `SERVED`. The
    control `paint-diff-hashes-the-staged-worker` drops `.build/worker`, the
    bundle cf uploads, from the hash.
    Checked by: `tools/tests/contract-paint-diff-skips-only-identical-served-bytes.test.ts`.

130. **A baseline validate already ran is a second run of the same proof.**
    `bun run controls` ran every distinct check once, serially, before
    planting anything: 324 s of the job's 624 s on PR 2080 (2026-12-06).
    Five of those checks are commands validate runs on the same commit:
    the narrowed suite, `routes:check`, perf-budget with the workerd route
    oracle, the build and typecheck, 116 s between them. A baseline exists so
    a red check's controls don't read as caught, and a red validate already
    blocks the merge and the promotion, so in GitHub Actions those five
    skip (`PROVEN_BY_VALIDATE` in `tools/lib/controls.ts`). The skip is
    only sound while validate runs each line ungated; the control
    `controls-skip-a-baseline-validate-dropped` takes `routes:check` out of
    validate. The same waste came back as page readings: on a push,
    browser-check and act-check read every page, and 11 baselines read one
    of those pages again for 432 s of the two shards' 573 s (2026-12-26), so
    a push skips those too (`provenByPageJob`).
    Checked by: `tools/tests/contract-controls-skip-only-what-validate-runs.test.ts`.

131. **`set -uo pipefail` leaves a workflow step's `-e` on.** GitHub runs
    a bash `run:` block as `bash -e {0}`, so `-e` is set before the first
    line, and a `set` line that omits `e` doesn't clear it. A step that
    keeps a command's exit code as data (`echo "exit=$?"`) then never sees
    a nonzero one: the shell exits on the command and the step fails.
    minify-repick.yml's Compare step was written that way, and its
    differential always exits 1 on a re-pick, so the job failed on all 4
    runs from 2026-12-03 to 2026-12-06 and never opened its PR while main
    shipped plain oxc for 3 stale picks. Wrap the command in `set +e` /
    `set -e`, as the other workflows do, or write `cmd || status=$?`.
    Checked by: `tools/tests/contract-a-workflow-step-reads-an-exit-code-only-past-set-e.test.ts`.

132. **A sample of identical bytes reads main again.** On a pull request,
    browser:check and act:check read the pages a diff reaches and 1 in 5 of
    the rest, so a reach the map and the per-page served diff can't see (a
    Worker route a page fetches after load) still gets read every few PRs.
    When every served byte matches the base (`servedHash` from gotcha 129,
    compared after both boots in `servedChange`), no such reach exists: each
    page reads as it does on main, whose push run reads every page. 66 of
    109 PRs before 2026-12-07 showed no wire-size change in assets, pages or
    Worker, and each of their four legs spent about 50 s on the slice.
    `sampled()` in `tools/lib/browser-pages.ts` drops it only on identical
    bytes, never on "no page changed"; the control
    `browser-sample-skips-on-no-changed-page` plants that shortcut. A change
    to a check itself still reads every page (`rereadsEverything`).
    Checked by: `tools/tests/contract-browser-check-reads-the-pages-a-diff-reaches.test.ts`.

133. **`setFixedTime` stops `Date` and leaves `performance.now` running.**
    The Chrome differential fixes each page's `Date`, but Playwright's
    `clock.setFixedTime` never touches `performance.now`. The demo on
    /garage/speculation scales one real interval, pointerdown to click,
    against the largest, so its bar read 0% when the two events shared a
    tick and 100% when they didn't. On 2026-12-07 three records of main
    agreed on 0% at one click and the re-pick read 100%, so the
    differential blamed the minifier for a page none of #2091's scripts
    run. The recorder now steps the page's `performance.now` 1 ms per read
    (`check-minify-diff.ts`); a stopped clock would hang /garage/horizon's
    `while (performance.now() < end)` loop.
    Checked by: `tools/lib/controls/minify-diff-reads-a-running-page-clock.ts`.

134. **The format hook read a nested worktree against the wrong root.**
    Sessions in `.claude/worktrees/<name>/` edit that worktree's files, while
    `CLAUDE_PROJECT_DIR` names the checkout that holds it. The hook ran
    `bun fmt` from there, and Bun reads `ignorePatterns` relative to the
    directory it runs in, so the file was
    `.claude/worktrees/<name>/src/pages/garage/horizon.html` and
    `src/pages/**` never matched. On 2026-12-07 an 8-line edit through the
    Edit tool came back as an 18,101-line diff. `tools/format-hook.ts` now
    runs from the nearest `bunfig.toml` at or above the edited file. The
    hook command runs `$CLAUDE_PROJECT_DIR/tools/format-hook.ts`, the main
    checkout's copy, so a session gets the fix once that checkout pulls it.
    Until then, restore the file and apply the edit from the shell.
    Checked by: `tools/tests/contract-bun-fmt-keeps-out-of-what-it-would-break.test.ts`.

135. **A BEM modifier's `--` read as a custom property.** Step 5c found
    property names with `--[a-z0-9][a-z0-9-]*` and no left boundary, so
    `.tab--active:hover` read as a definition of `--active`. `planNames` gave
    it a short name and `applyMangle` rewrote the class to `.tab--b`, which no
    `class="tab--active"` in the markup matches. A real `--active` would have
    done the same to the class through the unbounded token. The Rust port's
    literal cases found it on 2026-12-07; none of the 192 names in the real
    map was glued that day. TOKEN and DEFINITION in
    `tools/lib/mangle-custom-properties.ts` now refuse a `--` that follows
    `[a-z0-9-]`, the boundary `pruneUnread` already used. The spokeshave port
    (`crates/shave_names`) mirrors these regexes and has to follow.
    Checked by: `tools/tests/contract-mangle-skips-bem-modifiers.test.ts`.

136. **On a slow CPU Chrome paints half a window, and the rest of the parse
    moves it.** Chrome yields the HTML parser mid-document and paints what it
    has, so markup parsed after that frame counts as layout shift. luna.css's
    `.window:has(>.axp-tasks)` rail widened `/lwe/dac` from 644 to 844px once
    the task pane arrived, `/coffee` dropped 32px onto the HyperCam band, and
    `/pixel-peeper`'s statusbar fell from y 294 to 781 as content filled in
    above it. It never showed on a Mac at 4x, where first paint lands after
    `load`; a GitHub ubuntu runner at 4x read `/coffee` 0.0136 on 8 of 15
    loads (2026-11-20), and the Mac at 12x reproduces it. `DESKTOP_HOLD`
    (`<link rel="expect" href="#axp-first" blocking="render">`) holds the
    first frame until the shell after the window is parsed (it named
    `#axp-icons`, the shell's first element, until gotcha 148). Every
    renderer that ships `DESKTOP_CHROME` needs it in `<head>`.
    One page holds for something else: `/lens?url=` streams since 2026-12-26,
    and the end of its window arrives with its scan, seconds later. It holds for
    `#lx-wait`, the end of its first chunk, sends the icons and taskbar ahead
    of the window, and keeps the panes hidden until all three have parsed.
    Checked by: `src/worker/tests/contract-the-shell-holds-its-first-frame.test.ts`.

137. **A container that mounts the checkout gets dangling node_modules.**
    bunfig.toml's `globalStore` (#1809, 2026-11-22) makes each
    `node_modules/.bun/<pkg>` an absolute symlink into `bun pm cache` on the
    host. canary.yml's browser leg mounted only the checkout into the
    Playwright image, so `playwright-core/cli.js` was "Module not found" on
    every night from 2026-11-22. The leg's red covered the bun leg's real one
    on 2026-12-03. Any `docker run` that mounts the checkout also mounts the
    store at its host path: `store=$(bun pm cache)` and
    `-v "$store:$store:ro"`. A different target path doesn't work, because
    the links are absolute.
    Checked by: `tools/tests/contract-a-container-that-gets-node-modules-gets-the-store.test.ts`.

138. **A page on Workers Cache keeps the offer decision of whoever filled it.**
    #1830 (2026-11-23) offers the page dictionary only to a visit that
    continues, decided per request from `Sec-Fetch-Site`. The Workers Cache
    key sees the path and nothing else, so a cached page such as `/` serves
    the `Link: rel="compression-dictionary"` the filling request got: on
    2026-12-11 Seattle's copy of `/` had no link for any visitor, and Newark's
    lost it between two reads 12 minutes apart. The canary's dictionary probe
    landed on `/` and read "never fetched the offered dictionary", which
    failed its control from 2026-11-23 on. #2191's same-origin hop back to
    `/` still reads that colo's copy, so the probe now continues to
    `DICTIONARY_HOP`, a page the Worker answers itself.
    Checked by: `src/worker/tests/contract-the-dictionary-probe-continues-to-an-uncached-page.test.ts`.

139. **A Workers Cache hit carries its filler's per-request headers.**
    The cache answers before CachedPages runs and keys on the path alone, so
    anything serveWorkerRequest decides from the request ships to every later
    visitor of that colo's copy. #1830's dictionary offer did: on 2026-12-11
    `/` returned one Link state for `Sec-Fetch-Site: none`, `same-origin` and
    `cross-site` alike. The default entrypoint runs on hits too, so it
    restamps the offer on what `ctx.exports.CachedPages.fetch` returns
    (`withDictionaryOffer` in `lib/security.ts`). A new per-request header on
    a cacheable route goes there too, or gets a bail in `isEdgeCacheable`.
    Checked by: `src/worker/lib/tests/contract-a-cached-page-offers-the-dictionary-per-request.test.ts`.

140. **A clipped overflow leaves every scrollWidth alone.** On
    `/garage/html-over-js` at 390px a grid item grew to 480px inside a 334px
    section and put a button at x=396 to 440, where nobody could press it.
    `browser:check` passed, because the document read 390px and
    `main.content` 358px in a 358px box; only `act:check` failed, pressing the
    button (fixed in #1901, 2026-11-28). The clip came from `.fold`'s
    `content-visibility: auto`, whose computed `overflow-x` is `visible` and
    `contain` is `none`, so a walk up the tree for a clipping ancestor misses
    it too. The `cut` reading compares each button, link, input, label and
    summary with the viewport's edge and with how far its scrollers really
    scroll. Its first sweeps, on 2026-12-15, found a select on `/lwe/encoding`
    cut off at 320px, and a file picker on `/garage/html-over-js` that runs
    to 391px in WebKit with Linux's fonts and fits with a Mac's. Give a grid track `minmax(0, 1fr)` and a flex item
    `min-width: 0` so content can't widen them.
    Checked by: `tools/check-browser.ts`, `tools/lib/controls/cut-grid-item-in-a-clipping-fold.ts`.

141. **Local workerd types Markdown with a charset; production doesn't.**
    workerd's own asset server answers a `.md` file as
    `text/markdown; charset=utf-8`. Cloudflare's deployed asset layer answers
    `text/markdown`, so 66 rows of `verify-routes.ts` failed against production
    on 2026-12-15 while all 426 passed in the local boot. The `/*.md` rule in
    `public/_headers` sets the type. Keep it the only rule that does: matching
    rules join their values, so a second one sends the header twice. A content
    type that a static file gets by default has to be checked on a preview.
    Checked by: `src/worker/tests/contract-static-text-assets-ship-their-q11-twin.test.ts`, `tools/verify-routes.ts`.

142. **A sweep that operates one page in document order presses each button
    at a state no visitor starts from.** `/lwe/fuse` puts its version slider
    above the flash button, so act:check moved the slider to 0 and then
    pressed flash, which returns early below the floor. The crash at the
    default of 7 (gotcha 121) read as 0 failures. Earlier presses also hid
    later controls, and the sweep skipped those without saying so: 80 of 568
    on 2026-12-15, 50 of them on `/access`. Buttons now go before sliders,
    fields and selects, and a control an earlier press hid is read on a
    fresh page. Operating the 80
    found three selects on `/lwe/vigenere` with no name and two arrow buttons
    that did nothing on a one-stage pipeline. A fresh page for every control
    would be stricter and took 555 to 752 s where this order took 220 to
    252 s, so a button that breaks only before another button has been
    pressed can still be missed.
    Checked by: `tools/check-interactions.ts`, `tools/lib/controls/act-check-a-button-that-throws-at-the-default.ts`.

143. **A timer can't place a plant on one side of a browser's timing
    window, and a fixed settle can't wait for a busy page.** On 2026-12-19
    one of two browser:check controls went BLIND in 4 of 5 CI `controls`
    runs, 4 workers on 4 cores, and neither ever did locally. The shift
    plant fired 300 ms after load to land inside Chrome's 500 ms
    `hadRecentInput` window (gotcha 102); traced, it landed 608 ms after
    Chrome's input stamp, so the planted skip had nothing to skip.
    /garage/round-trip fills its results after 2 rounds of fetches; traced
    loads shifted 1466 to 2540 ms after navigation, up to 780 ms of render
    after the last response, and the 1500 ms settle read 456 ms after the
    latest. The shift plant now acts inside a real click, which Chrome flags
    in the same frame at any delay. A reading now waits until every request
    has its response headers, the main thread is idle and two frames have
    passed, then takes the observer's queued entries. Plant against an event
    that opens the window, never a delay.
    Checked by: `tools/check-browser.ts`.

144. **An HTML comment regex that matches only `-->` misses `--!>` and trips
    CodeQL `js/bad-tag-filter`.** The HTML5 comment-end-bang state closes a
    comment on `--!>` as well as `-->`. In #2432 (2026-12-27), extracting
    `documentTally`'s comment strip added `LENS_ELEMENTS.tallyComment` with
    closer `/-->/g` right beside `LENS_ELEMENTS.comment` (`/-->|--!>/g`),
    filing CodeQL alert #162 on merge, and two other Worker scans
    (`webmention-send.ts`, `lib/mf2.ts`) carried the same gap. Reuse the
    shared comment closer or spell every generic HTML comment closer
    `--!?>` / `(?:-->|--!>)`. Literal marker regexes (`<!-- axp:shell -->`)
    are unaffected.
    Checked by: `tools/tests/contract-codeql-guards.test.ts`.

145. **A computed property write (`obj[key] = domText`) collapses static taint
    onto every property of `obj`.** In `src/pages/access/index.html`,
    `n[key] = n.why.slice(...).trim()` wrote DOM text onto the node record
    through a variable key. Because `key` is dynamic, CodeQL marked every
    property of `n` tainted—including the numeric layout coordinates `n.x`
    and `n.y`—and filed `js/xss-through-dom` (alert #160) at
    `canvas.innerHTML` even after every text field and `n.status` (#2361)
    were escaped. Assign named properties directly (`n.bet = val`,
    `n.costs = val`, `n.blocker = val`) on DOM-populated records, and inspect
    the SARIF `codeFlows` before guessing which field an alert traces.
    Checked by: `tools/tests/contract-codeql-guards.test.ts`.

146. **A root `bun audit` skips standalone lockfiles outside the workspace,
    and pnpm-migrated lockfile entries can freeze transitive ranges.**
    `lens-reader/` sits outside `package.json`'s `workspaces` on purpose, so
    `bun run deps:audit` and `deps-pin.yml`'s `Audit` step read only the root
    `bun.lock` while six `domutils` advisories (2 high, 4 moderate, Dependabot
    alerts #27–#32) sat in `lens-reader/bun.lock`. In the same lockfile,
    exact versions carried over from pnpm (`"domutils": "4.0.2"` inside
    `css-select@7.0.0`'s metadata instead of npm's `"^4.0.2"`) caused
    `bun audit fix` to report the upgrade as blocked until the lockfile was
    re-resolved. Audit every tracked `bun.lock` (`--cwd lens-reader` as well
    as root).
    Checked by: `tools/tests/contract-bun-audit-covers-every-lockfile.test.ts`.

147. **A skipped CI run is green, and green promotes.** GitHub counts a
    skipped required job as passed, and `promote-production.yml` starts on any
    successful push run. So the `served` job in `ci.yml`, which decides what
    the other jobs can skip (2026-12-31), could wave through 3 things. A gate
    that crashed would skip everything, so a job skips only on finding its own
    id in the `skip` output, and an empty one runs it. A README merged on top
    of a red `main` would skip to green and ship the red commit, so a push
    compares with `production`, never with its parent, and promotion refuses a
    run that cut no `served-manifest` artifact. And a title is a claim: of the
    36 merges before that day, rolls aside, 10 of 12 `chore`s moved a served
    byte. So a type drops advisory jobs on a pull request, never `validate` and
    never on a push, and only the bytes say whether the site moved.
    Checked by: `tools/tests/contract-ci-skips-only-what-serves-the-same-bytes.test.ts`.

148. **Whatever nav.js paints at boot, every reload paints twice.** `boot()`
    waits two frames so the page can paint first, so the shell state it filled
    in arrived one frame late. On 2027-01-02, reloads of 10 production pages
    all did the same: "Ctrl K" became "Cmd K" and slid 11 pins 4px, Back and
    Forward dimmed, the clock and the speaker appeared, the section's pin
    pressed in, and a scrolled page jumped from the top to its saved place.
    Layout shift barely counts any of it: most of it moves nothing.
    Anything the shell reads from this browser (platform, clock, storage,
    history, scroll, and WebMCP's tray icon once its tools have registered in
    the tab) is set in `tools/photos/first-frame.ts`, an inline script
    the first frame waits for, and nav.js calls the same functions afterwards.
    An island also keeps the height it had on the last visit until its rows
    come, so a reload doesn't push down what follows it. Only Chrome honors the
    hold; the other engines run the same script but may paint before it.
    What the script shows, the homepage has to style before `luna.css` lands:
    its critical block is kept by hand, and it sized the speaker's old `<svg>`,
    so the new first frame drew a 752px sprite sheet on a cold load.
    Checked by: `tools/check-browser.ts`, `src/worker/tests/contract-the-shell-holds-its-first-frame.test.ts`.
