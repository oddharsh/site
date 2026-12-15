# Reducing the site toolchain

Decision record and roadmap, 2026-12-15. Measurements use
[9360d4c1d](https://github.com/oddharsh/site/commit/9360d4c1d7e904990b9d262421d5bb9ebc074d6c)
on macOS arm64. Bun can build the five Workers, `cf` can consume their
prebuilt output, and bare workerd can run the site with its counter.
**Keep Wrangler in the root install until the remaining callers have a home.**
Removing it today would break development and maintenance commands.

## Next PRs, in order

1. **Move Reader's manual deploy to the existing prebuilt path.** Reuse
   [the auxiliary bundle writer](../../tools/lib/build-output.ts) and
   [the deploy wrapper](../../.github/deploy-cf.sh). From the root, test
   `bun tools/lib/build-output.ts lens-reader`, then run the pinned
   `cf deploy --prebuilt --dry-run --provision=false` from the Reader
   directory. This passed at 40.19 KiB gzip. Without `--prebuilt`, the
   same dry run refused the standalone project for lack of a dev server.
   Preserve the current deploy's binding and provisioning protections.
   Keep the separate Reader install and its DOM comparison tests.
2. **Adopt the next eligible Bun through the existing pin process.** The
   December 15 canary reproduced the build and passed the local gate.
   After the pin lands, replace the ZIP branch in
   [downloadBun](../../tools/lib/bun-gates.ts) with `Bun.Archive.extract`.
   Test both archive formats, missing executables and corrupt downloads.
   Keep the shell bootstrap independent of Bun. Retire the ZIP and
   ES2026 watches once the baseline and candidate both pass.
3. **Use bare workerd for local auxiliary development where it fits.**
   Start with Reader. Compare local routes, exceptions, reloads and the
   Reader corpus against the existing dev command. For Ask, first check
   which bindings need remote services. The site already runs in bare
   workerd. Revisit the `config/dev` Wrangler declaration and its contract
   test alongside the remaining `cf dev` entry points.
4. **Port [the Worker test harness](../../tools/test-workerd.ts) to
   Bun.build.** Compare module edges, selected files, per-file results and
   host-only stubs against esbuild. Exercise the per-module import.meta
   rewrites and the planted failures. Removing only the esbuild declaration
   saves zero lock entries because Wrangler also requires it.
5. **Isolate Wrangler's remaining callers.** The
   [caller inventory](../../tools/tests/contract-wrangler-runs-only-where-cf-cannot.test.ts)
   covers the canary harness, version-only secrets, and three consumers
   of the token helper. Preserve the 30-day analytics window, Workers AI
   latency comparisons, and the ability to stage a secret without changing
   traffic. Keep Wrangler's own harness with its candidate checks. Require
   a fresh install, full CI and preview parity before removing the root pin.

## What the smaller install proved

In a disposable source archive, compare a frozen install with a second
clean install after removing Wrangler from the root and three workspace
manifests and catalog, plus direct esbuild and av2-tone. Keep the Miniflare
and workerd overrides. The reduced trial trusted lifecycle scripts only for
workerd. Reader used its own frozen install in both cases.

| Root lockfile trial | Package records |
| --- | ---: |
| Current after [#2232](https://github.com/oddharsh/site/pull/2232) | 224 |
| Remove only av2-tone | 223 |
| Remove only direct esbuild | 224 |
| Remove Wrangler declarations | 174 |
| Remove all three | 146 |

Of the 78 removed records, 27 have OS or CPU constraints. These counts
include optional platforms. They do not measure local disk or browser
bytes. The reduced install still contains Miniflare and Sharp through
`cf`. AV2 is a workstation candidate for a separate pinned install. Keep
its encoder and WASM reproduction path intact.

- `bun run build` and `bun run served:manifest` produced identical manifests
  covering 1,494 URLs. The main Worker SHA-256 in both builds was
  `49e2ed8d4e842713df16314724e0794eed56986affa25876b88e6f8e684a8cd6`.
- All five prebuilt deploy dry runs passed with provisioning off. The
  site's version-create dry run passed too. The CLI warned about asset
  overlap on coffee and Serendipity and experimental counter metadata.
  No upload or live binding change was tested.
- With the counter loaded, 421 of 421 route checks and 150 booking tests
  passed. The reduced install failed `bun run test:workerd` at the missing
  esbuild import. It cannot pass the repository's Wrangler install check.
- A separate Bun metafile check found no npm inputs in the site, counter,
  Garage or Ask. Reader bundled Readability, htmlparser2 and entities.
  Both tested runtimes exposed HTMLRewriter without DOMParser on the
  pinned versions. Keep the Reader's mutable DOM and linkedom test oracle.

## Upgrade signals

| Component | Measured boundary and next decision |
| --- | --- |
| Bun | Compared `c24943a` with [835db4a](https://github.com/oven-sh/bun/commit/835db4a3fcb81f76d89aacc6e519953a22c5e296), three commits behind [the sampled head](https://github.com/oven-sh/bun/commit/dc57253f638c05d8e0ae4e8efd5aff6ead084498). The canary passed 2,209 tests on the regular install and matched all static hashes and Worker bytes on the reduced one. A deflated executable ZIP extracted byte-for-byte. The existing type probe passed all three ES2026 APIs. |
| cf | Released 1.1.0 passed the dry runs. [Head](https://github.com/cloudflare/cf/commit/6e966d5c7e9ca5de0aa560b208659b355361f115) still declares Miniflare. Test [structured errors](https://github.com/cloudflare/cf/pull/973) in the CLI wrapper once released. [Hoisted discovery](https://github.com/cloudflare/cf/pull/1026) still needs a declared delegate. Track [the milestone](https://github.com/cloudflare/cf/milestone/2) without assuming a release date. |
| workerd | Both `1.20261211.1` and [1.20261214.1](https://github.com/cloudflare/workerd/commit/a28e38fda113095d392f5441952fc9627bc81be6) accepted 27 serve keys at the same site compatibility date. Keep the multi-Worker boot until [#9023](https://github.com/cloudflare/workerd/issues/9023) clears both coffee routes. Both exposed Temporal. Both returned 73 bytes with no, correct and wrong zstd dictionaries. Keep precomputed deltas pending [#6967](https://github.com/cloudflare/workerd/issues/6967). |

The [existing probes](../../tools/lib/upstream-watches.ts) also rule out
three tempting swaps. On the candidate, Bun's JS output cost 71 more Brotli
bytes than Oxc on the fixtures, and Luna CSS cost 2,527 more than Lightning
CSS. Bun.Image still reduced the 16-bit sample to 8 bits and ignored linear
resize. Keep the photo encoders and metrics tools. Align Oxc with
spokeshave upstream through its conformance suite before retiring the
second native binding. Do not override its exact pin locally.
