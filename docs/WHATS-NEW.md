# What the bumps brought

Each entry takes a round of version bumps and says what changed, why upstream
went that way, and what this site can do now that it couldn't before. Newest
first. The style owes a debt to Jason Stoddard's *Schiit Happened*, which
explains a company by explaining its decisions, the wrong turns included.

`bun run whats-new` gathers the facts and `whats-new.yml` comments them on every
dependency PR. An entry adds the judgment, through the
[`whats-new` skill](../.claude/skills/whats-new/SKILL.md). Each change ends in
one verdict:

- **Adopt**: worth doing, with the file it touches.
- **Try**: a switch to flip, and what to watch.
- **Watch**: blocked or unproven, with the fact that would change it.
- **Nothing here**: read, checked against the code, no use.

"Upstream says" is followed by a link. "My read" marks an inference.

## 2026-12-26: defaults with dates on them

Open bumps: workerd 1.20261223.1, cf 1.4.0, the 2026-12-17 compatibility date,
wrangler acc1aba, oxc-minify 0.164.0, butteraugli 0.10.0, fast-ssim2 0.10.1,
jixel 0.5.17, cc 1.16.0 and create-github-app-token 3.5.0. None had merged when
this was written.

### workerd is paying down its string bugs on a calendar

Three flags turn on within 8 days of each other: `zlib_string_utf8_standard` on
2027-01-19, then `blob_string_parts_usvstring` and `websocket_send_usv_string`
on 2027-01-26. All three fix one mistake. A JavaScript string can hold half of a
surrogate pair, workerd wrote that half out as 3 bytes that aren't valid UTF-8,
and the specs (or Node, for zlib) write U+FFFD instead.

Upstream says each one [follows the WHATWG spec](https://github.com/cloudflare/workerd/commit/d041495ba)
or [matches Node](https://github.com/cloudflare/workerd/commit/ffa4792b5). My
read: a runtime can't fix a byte-level bug in place, because somebody's
checksum depends on it, so it dates the fix and lets each Worker cross when it
moves its own date. Ten flags are dated after the 2026-12-09 we run today, and
4 of them land on 2027-01-12.

**Nothing here.** The one WebSocket we open sends `JSON.stringify` output
([`lens-wire.ts:303`](../src/worker/lens-wire.ts)), which escapes a lone
surrogate, and the Worker builds no Blob from strings and never calls
`node:zlib`. The 4 flags on 2027-01-12 cover aborts and cancels over RPC, Ed25519
verification and `node:events` arguments; no Worker here disposes a pending RPC
call, verifies Ed25519 or imports `node:events`. #2387 moves the date across one flag, `udp_ingress`, and no Worker
here has a `connect()` handler. Its remote route check failed on 3 routes with
a 500, which I haven't explained; rerun it before blaming the date.

### `workerd serve` now obeys your proxy

workerd reads `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` by default. Upstream
says it's so Workers can use a proxy ["without changing application
code"](https://github.com/cloudflare/workerd/commit/f17ea7357). Its release
notes don't mention it: 4 releases carry 380 characters between them, all of it
compare links. The field shows up in `workerd.capnp`.

Measured 2026-12-26, one Worker fetching `http://example.com`:

| workerd | `HTTP_PROXY` unset | `HTTP_PROXY` set |
|---|---|---|
| 1.20261217.1 | origin's 404 | origin's 404 |
| 1.20261223.1 | origin's 404 | the proxy's answer |

**Adopted.** `routes:check` boots workerd with a proxy that refuses every
connection ([`DEAD_PROXY`](../tools/lib/workerd-boot.ts)), so no row can depend
on an outside host. A recording proxy in its place counted 20 connections a run:
16 to `cloudflare-dns.com` and 4 to `raw.githubusercontent.com`. All 442 rows
pass the same way without them. The other local boots still inherit the shell's
environment, so a shell with a proxy set changes what they talk to.

### cf stopped guessing for you

cf 1.3.0 breaks scripts on purpose. It used to fill in an API's documented
defaults and send them; now it leaves them out, and an option the API requires
has to be typed. In the shipped command list that's
`--namespace: string default="default" -> string required` in 25 places.
Upstream's commit title is ["keep API defaults
informational"](https://github.com/cloudflare/cf/commit/59e592c). In 1.4.0,
`--dry-run` prints the request the command really sends.

My read: both moves make the CLI a thinner window onto the API. A default baked
into a client goes stale when the server changes its mind, and a dry run that
paraphrases the request can hide exactly that. oxc made the same kind of choice
this week, when its parser stopped building module records unless asked, because
["the formatter only needs the AST and
diagnostics"](https://github.com/oxc-project/oxc/pull/31819).

**Nothing breaks here.** Our tools call 18 cf commands, and no option on any of
them became required. **Adopt** `--dry-run` in
[`aux-builds.ts`](../tools/aux-builds.ts), which edits Workers Builds
configuration on the live account: printing the exact request first is a review
step it doesn't have. One gap turned up on the way. The contract test for our cf
calls checks that every command and flag exists, and it would pass a flag that
had become required and that we never send.

### oxc is learning to read whole objects

0.164.0 lists 51 minifier features. The interesting cluster drops unused
properties from read-only object literals, inlines the constant ones, and
removes methods nobody calls. My read: that's a step from shortening each
expression toward proving what a program uses, which is Closure Compiler's old
territory.

It cut 1.15 KiB gzip from the Worker bundle (320.60 to 319.45 KiB, #2390) and
nothing from the client scripts, which keep their globals on purpose
([`oxc-minify-options.ts`](../tools/lib/oxc-minify-options.ts)). **Adopt** by
merging #2390. A new `codegen.comments` option keeps `@__PURE__` and JSDoc in
minified output. It's off by default and only helps code a bundler reads next,
so it's **nothing here**, and worth remembering for timbrado or halflight if
either ships minified.

### The App key could go away, for somebody else

create-github-app-token 3.5.0 can mint a token through GitHub's OIDC, so a
workflow needs no stored private key. That would retire
`RELOCK_APP_PRIVATE_KEY`, which every scheduled job that opens a PR holds today.

The release notes say "support GitHub Actions OIDC authentication" and stop
there. The [README](https://github.com/actions/create-github-app-token#create-a-token-using-github-actions-oidc)
in the same release says the App must be owned by the organization that owns the
repository, and `oddharsh` is a personal account.

**Watch.** It opens up if GitHub extends it to personal accounts or the repo
moves to an organization. It would also need the App's client id, since OIDC
refuses the numeric App ID we pass today
([`bot-pr-token`](../.github/actions/bot-pr-token/action.yml)).

### The photo metrics gave up unsafe and lost nothing

butteraugli 0.10.0 deletes its `unsafe-performance` feature and builds with
unsafe code forbidden. [Upstream
says](https://github.com/imazen/butteraugli/releases/tag/v0.10.0) the safe
kernels matched or beat the unsafe ones in 7 of 8 workloads, so the switch had
stopped paying for itself. It also fixes an 18% peak-memory regression on 16 to
40 MP images, and our HIFs are 40 MP. fast-ssim2 0.10 renamed its pixel types,
which #2384 already follows.

I scored 51 pairs (17 photos at 400 px, 3 JPEG qualities, ssimulacra2 from 55.7
to 90.4) with the old and new builds. The largest difference was 0 on all three
scores. **Adopt** both, after the check
[`Cargo.toml`](../tools/photos/photo-metrics/Cargo.toml) asks for: this covers
8-bit thumbnails, and the archive decision rides on 16-bit 40 MP frames, which
`photo-metrics-parity.ts` measures.

### Bun shipped a diff engine and forgot to mention it

This one landed with the 1.5.0 pin. `Bun.diff` writes unified patches natively,
and the GitHub release for 1.5.0 never names it. I found it by diffing
`bun-types` between the two versions. **Adopted**: `bun run whats-new` is built
on it, so the tool that reads changelogs exists because of something one left
out.

### No use, checked

`wrangler` acc1aba's 8 changesets mostly fix Pages config, the Vite plugin and an
email routing hint, none of which run here. The one that reaches us stops
Miniflare's inspector from crashing when the runtime shuts down. `@cloudflare/config` 1.3.1 and
`build-output-utils` 1.0.5 move a default date we always set ourselves. jixel
0.5.17's notes say "some optimizations"; its pin is a re-measurement either way.
cc 1.16.0 only builds `zenc`.
