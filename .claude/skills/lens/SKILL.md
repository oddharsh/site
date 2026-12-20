---
name: lens
description: Operate /lens, the page inspector on aadhar.sh. Warm or seed its Browser Run caches before a demo, add or change an interaction recipe (/lens/browser?do=<id>), and read which browser engine answered (Kitesurf or Chromium). Use on "warm lens", "lens demo", "the Browser pane is blank", "out of browser minutes", "new lens recipe", "engine says chromium-binding", "is Kitesurf serving".
---

# /lens

Browser Run's free plan allows 6 calls a minute and 10 browser-minutes a day, shared by `/lens/shot`, `/lens/browser` and `/lens/wire`. Every command below that renders spends from that budget, so run each once and read its output before running another. `lens-seed.ts` writes production KV: ask the owner before running it without `--dry-run`. Changing `BROWSER_RUN_TOKEN` is a secret change; hand it to the owner through the [rotate-secret skill](../rotate-secret/SKILL.md).

## Kitesurf for the Browser view
`/lens/browser` (the Browser view) renders on Kitesurf, Cloudflare's WASM browser
engine for agents, through the Browser Run BINDING, with no credential. Nothing
needs turning on. It asks `quickAction` for `browser: "kitesurf"`, and the
binding validates that name (measured 2026-09-28: an invented engine is
rejected with `expected "kitesurf"`), so the view reports `engine: "kitesurf"`.

Kitesurf refuses options it has not implemented, by name, with a 501. A
`deviceScaleFactor` of 1 is dropped before the call because it is Chromium's
default; any other refused option makes the call retry once on Chromium, and the
view then reports `engine: "chromium-binding"`. If renders start reading
`chromium-binding` in Workers Logs, look for that 501 before assuming Kitesurf
went away.

### The REST fallback, for a deployment with no binding

Before 2026-09-28 the binding rejected the `browser` key outright, so Kitesurf
was REST-only and needed a token:

```bash
# Cloudflare dashboard -> API Tokens -> Create Custom Token
#   Permission: Account · Browser Rendering · Edit
bun run secret:version put BROWSER_RUN_TOKEN
```

**That is an EDIT scope.** It lives as a Worker secret, never in GitHub, so the
repo's no-write-token rule is untouched — but it is not a read token and should
not be described as one. The binding now wins whenever it exists, so production
no longer reads this secret. Deleting it and the REST branch of `runBrowserAction` is the open
follow-up; do it with `bun run secret:version delete` and read gotcha 25 first.

`browser=kitesurf` is documented only on Cloudflare's Kitesurf page, not in the
Quick Actions reference. The code therefore tries the parameter, falls back once
on a 400, and remembers the answer for the isolate. If Cloudflare ships it into
the binding, delete the REST branch and the token with it (it has; see above).

**The selector rides `/browser-run/<action>`, not `/browser-rendering/<action>`.**
Both spellings route, so the wrong one drops the opt-in without an error. Fixed
2026-08-08; `restUrl()` in `src/worker/lens-render.ts` is the single source and a contract
test pins the path.

**`engine: "kitesurf-requested"` means the selector was sent and the call came
back 200.** It does NOT mean Kitesurf served the render: the response envelope
carries no engine field, so an endpoint that ignores the parameter is
indistinguishable from one that honours it. The control that settles it sent an
invented engine name; it lived in `tools/` as `check-kitesurf.ts` until 2026-10-04 and
is in git history. A rejection proves the parameter is validated,
which is what makes a 200 carrying `kitesurf` mean Kitesurf; on that verdict,
promote the label in `src/worker/lens-render.ts` to a bare `kitesurf` and record the date
and outputs at the control. Ration it: the account has 10 free browser-minutes a
day and `--render` spends from the same budget `/lens/browser` does.

Read which engine actually answered, and the shape it measured:
```bash
curl -s 'https://aadhar.sh/lens/browser?url=https://react.dev/' | jaq '.engine, .shape'
```

## Warm the /lens browser caches before a demo

Browser Run on the free plan allows 6 calls a minute account-wide and 10
browser-minutes a DAY, shared by `/lens/shot`, `/lens/browser` and `/lens/wire`.
One render costs about 19s of that. So the Human and Browser panes are fine on a
quiet afternoon and blacked out the moment anybody leans on them, which is
exactly what a live demo does.

Every browser route caches to KV for 6h, so the fix is spending the budget
EARLIER rather than asking for a bigger one. Run this within 6 hours of the
demo, because an expired warm is the same as no warm:

```bash
bun tools/lens-warm.ts                 # the seeded /lens chips, production
bun tools/lens-warm.ts https://foo/    # specific URLs instead
```

It performs REAL Browser Run calls, away from an audience. Re-running it is also
the check: an already-warm URL comes back cached in milliseconds and bills
nothing. There is deliberately no `--check` mode, because a probe that reports
"is this warm?" warms it as a side effect, and a miss costs a full render.

**When the daily allowance is already gone, warming has nothing left to spend.**
The allowance resets at 00:00 UTC and not before, so a demo landing after that
ceiling needs the other script:

```bash
bun tools/lens-seed.ts --dry-run   # capture locally, write nothing, print sizes
bun tools/lens-seed.ts             # capture and seed production KV (24h TTL)
```

That drives real headless Chrome on this machine (playwright-core, channel
chrome) and writes the results into the same cache keys Browser Run would have
filled. Every byte still comes from a real browser really loading the real URL.
What changes is WHERE the browser ran, and the snapshot says so: it carries
`engine: "chromium-local-capture"`, which the pane prints under every comparison
it draws. **Do not relabel those as `chromium-binding` to make the caption
tidier.** The server already reports a cache read as "KV cache", so nothing
claims to be a fresh render.

Two fields are honestly derived rather than captured, and both are marked at the
code: `markdown` comes from this repo's own HTML-to-Markdown converter run over
the rendered DOM, since there is no way to ask Browser Run for its own, and
`accessibilityTree` is rebuilt from CDP's flat AX node list.

It seeds three keys per URL, so all three browser-backed tabs survive:
`lens:browser:<sha>` (the Browser pane), `lens:shot:<sha>` (the Human view's
fallback screenshot for a site that forbids framing), and `lens:wire:<sha>`
(the Wire tab). Pass `--no-shot` or `--no-wire` to skip either.

**The Wire capture reuses the production summariser rather than reimplementing
it.** `/lens/wire` builds its entire payload by handing raw CDP events to
`summariseWire(events, url)`, so a local CDP session produces the same events and
the same exported function turns them into the payload. That matters because the
summariser owns real judgement calls: a `loadingFailed` carrying a status is
`aborted` rather than `failed`, wire bytes come off `loadingFinished` and not off
the response, and a redirect arrives as a second `requestWillBeSent` on one id. A
hand-rolled copy would drift from all three silently.

One gap worth knowing: the Wire pane does not display `engine`, so a locally
captured waterfall does not announce itself there the way the Browser pane does.
That is true of a real `chromium-cdp` capture too, so it is a pre-existing gap
rather than something this introduces, and the field is in the JSON either way.

Both scripts take their target list from `tools/lib/lens-chips.ts`, which
reads the chips out of the shell renderer in `src/worker/lens.ts`. Adding a
chip there is all it takes; nothing needs updating here.

The TTL is a day rather than a week on purpose. A stale local capture outliving
the outage it covered is the failure to avoid, and the site returns to live
Browser Run renders the moment the entries expire. To undo sooner, delete the
`lens:browser:<sha>` and `lens:shot:<sha>` keys the script prints.

## Add or change a /lens interaction recipe

Recipes are the fixed scripts `/lens/browser?do=<id>` runs inside a page before
reading it. They live in `src/worker/lens-recipes.ts` and are published
verbatim, so anyone can check what ran:

```bash
curl -s 'https://aadhar.sh/lens/browser?recipes=1' | jaq '.recipes[] | {id, label}'
curl -s 'https://aadhar.sh/lens/browser?url=https://example.com&do=expand' | jaq '.interaction'
```

**Rules a new recipe has to clear, each pinned by a contract test.** It must not
click or submit anything. It must not contain `fetch(`, `XMLHttpRequest`,
`eval(`, `new Function`, `document.cookie`, `localStorage`, `sendBeacon` or
`postMessage`, because a recipe is a DOM edit and never a network actor. Its id
must match `/^[a-z][a-z0-9-]{1,15}$/`. And it reports through
`__receipt({acted, scanned, note})` with integers and a fixed enum only, never a
string lifted off the page: that string would be the one place attacker bytes
could ride back into our JSON.

`acted: 0` is a success, not a failure. `scanned` is what makes it readable
("examined 37 overlays, none matched"), so populate it.

**An ASYNC recipe is not buildable until the probe says so.** Both shipping
recipes are synchronous. Anything whose effect lands after a tick needs
`waitForTimeout` to delay the capture, and whether that key is accepted and
lands after injection is what `lens-inject-probe.ts` in `tools/` measured (deleted
2026-10-04; restore it from git history to re-run).

Seven cases, one render each, spaced 11s apart against the 6/min account-wide
ceiling. Read case 1 first: if the synchronous marker does not survive the
capture, nothing here works. Case 3 against case 4 is the async verdict.

The one case that script cannot run is the Workers binding, which only exists
inside a Worker. The `dev:remote` script ran it locally until 2026-12-07; bare
workerd has no BROWSER binding, so it needs a deployed Worker now (a branch
preview, or production):

```bash
curl -s "$URL/lens/browser?url=https://example.com&do=expand" | jaq '.interaction, .engine'
```

A binding that refuses `addScriptTag` surfaces as the existing `upstream_not_ok`
502 carrying `unrecognized_keys`, the same signature the Kitesurf probe gave.
