// HTML templates rendered by the Worker. Windows XP / Outlook Express
// visual theme — matches the resto-mod aesthetic of aadhar.sh. The CSS
// page-specific rules live inline; shared Luna window chrome comes from the
// cacheable /luna.css stylesheet.
//
// That link is RELATIVE, like the /nav.js one beside it. It was absolute
// (https://aadhar.sh/luna.css) so that cal.aadhar.sh could reach it, and that
// never worked: the site's CSP says style-src 'self', which on cal.aadhar.sh
// means cal.aadhar.sh, so the browser refused the cross-origin sheet there too
// (measured on production 2026-09-23). What the absolute URL did do was break
// every other host. Under wrangler dev and on a preview URL /coffee fetched
// PRODUCTION's luna.css, the CSP refused it, and the page painted with no shell
// styling until nav.js booted: bun run cls read that as a 0.345 layout shift,
// the worst on the site, and production could not reproduce it.
//
// design vocab:
//   - .window              outer panel, blue title bar + chrome buttons
//   - .title-bar        title strip with glossy gel min/max/close controls
//   - .content             inner workspace (white)
//   - .xp-group            sunken group-box ("Available slots", "Your info")
//   - .xp-day-label        day header in the slot list
//   - .slot-btn            individual time slot (raised → pressed when picked)
//   - input / textarea     sunken 3D look (dark TL, light BR)
//   - button.xp-button     raised 3D look (light TL, dark BR), pressed on :active
//
// Templates take an optional `env.BASE_PATH` so they can be mounted under
// /coffee on aadhar.sh as well as bare at cal.aadhar.sh. Form action +
// inline JS endpoints are prefixed with whatever path the request came
// in on; the router sets env.BASE_PATH per-request.

// The desktop partial the rest of the site ships. cal is staged beside public/
// in .build with the same relative layout as the source tree, so this one path
// resolves in both. Emitted only under /coffee (see `onShell` in shell()): on
// the bare cal.aadhar.sh fallback the shell's links would be cross-origin and
// /nav.js 404s, so that host stays a standalone window, as it always has.
import { DESKTOP_CHROME, DESKTOP_HISTNAV, DESKTOP_TOP } from "../../src/worker/lib/desktop.ts";
// The site's island contract, imported the same way desktop.ts is: island.ts
// and html.ts are pure modules that never reach cloudflare:workers (gotcha 16).
// cal builds strings with the site's esc(), so what it hands island() is
// already escaped and goes in through unsafeHtml.
import { unsafeHtml } from "../../src/worker/lib/html.ts";
import { esc } from "../../src/worker/lib/http.ts";
import { island, islandScript } from "../../src/worker/lib/island.ts";
import type { Booking } from "./booking.ts";

const STYLES = `/*min*/
* { box-sizing: border-box; }

html {
  background: var(--face);
  color: var(--ink);
  -webkit-font-smoothing: subpixel-antialiased;
}
body {
  /* match the main site (aadhar.sh): Verdana first for the chunkier,
     period-correct sub-pixel rendering. Tahoma is the XP UI font but
     reads too "modern" on macOS (which falls back to Arial). Verdana
     is web-installed everywhere and gives the bolder 2003 weight. */
  font-family: var(--font-ui);
  font-size: var(--text-lede);
  line-height: 1.4;
  margin: 0;
  padding: 24px 12px 48px;
  min-height: 100vh;
}

.window {
  max-width: 720px;
}
/* The coffee icon is page-specific; Luna owns the title strip and controls. */
.title-bar .icon {
  width: 14px; height: 14px; margin-right: 6px;
  background: var(--paper);
  border: 1px solid var(--blue-40);
  display: inline-block;
  position: relative;
  flex: 0 0 14px;
}
.title-bar .icon::before {
  content: "☕";
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 10px;
  filter: grayscale(0.2);
  text-shadow: none;
}

.content {
  background: var(--paper);
  /* sunken inner bevel */
  border-top:    1px solid var(--darkshadow);
  border-left:   1px solid var(--darkshadow);
  border-right:  1px solid var(--highlight);
  border-bottom: 1px solid var(--highlight);
  padding: 14px 18px 18px;
}

h1 {
  /* matches the aadhar.sh main-site h1 stack so the two pages feel
     like the same site visited at a different window. */
  font-family: var(--font-caption);
  font-size: 18pt;
  font-weight: bold;
  color: var(--blue-40);
  margin: 4px 0 8px;
  letter-spacing: -0.01em;
  text-wrap: balance;   /* horizon: even heading line breaks, no JS */
}
.lead {
  font-size: var(--text-body);
  color: var(--ink-soft);
  margin: 0 0 12px;
  text-wrap: pretty;    /* horizon: avoids orphans/ragged last line */
}

a { color: var(--link); text-decoration: underline; }
a:visited { color: var(--link-visited); }
a:hover { color: var(--link-hover); }

/* ── group boxes (Windows GroupBox controls) ────────────────────────── */
.xp-group {
  position: relative;
  border: 1px solid var(--shadow);
  border-radius: 0;
  padding: 14px 12px 12px;
  margin: 16px 0;
  background: var(--paper);
  /* inner inset */
  box-shadow:
    inset 1px 1px 0 var(--surface-desktop),
    inset -1px -1px 0 oklch(100% 0 0);
}
.xp-group > .legend {
  position: absolute;
  top: -8px; left: 10px;
  background: var(--paper);
  padding: 0 6px;
  font-size: var(--text-ui);
  font-weight: bold;
  color: var(--blue-40);
}

/* ── slot listing ───────────────────────────────────────────────────── */
.xp-meta {
  color: var(--ink-dim);
  font-size: var(--text-sm);
  margin: 0 0 8px;
}
.xp-day-label {
  /* Tahoma isn't installed on macOS by default, so the previous stack
     fell back to Helvetica/Arial and read "Snow Leopard system" rather
     than "Windows XP UI". Trebuchet MS *is* installed on Mac and is
     period-correct (it was the Microsoft Office / Control Panel display
     font in the XP era). Verdana fallback for systems missing it. */
  font-family: var(--font-caption);
  font-weight: bold;
  font-size: var(--text-ui);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--blue-40);
  margin: 14px 0 4px;
  padding-bottom: 2px;
  border-bottom: 1px dotted oklch(80% 0.03 240);
}
.xp-day-label:first-child { margin-top: 0; }
/* The slot list is a list box: a fixed height with its own scrollbar, about
   three days tall so a fourth peeks in and says there is more. The page bakes
   a 5-day placeholder and the live list differs (8 days and 52 slots on
   2026-11-10), so a list that grew with its content pushed the form down
   after paint: layout shift 0.047 to 0.05 in 6 loads under 4x CPU throttle. */
#coffee-slots {
  height: 264px;
  overflow-y: auto;
  padding: 8px 10px;
  border: 1px solid var(--luna-field-border, #7f9db9);
  background: var(--luna-field-bg, #fff);
}
.slots {
  list-style: none;
  padding: 0;
  margin: 0 0 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 4px;
}
.slots li { margin: 0; }
/* The host's reschedule picker: a LABEL wrapping a real radio, like the public
   .slot-btn list below, in a plainer sunken well that marks it as the host's
   form. :has() gives the selected one the pressed reading without a line of JS. */
.slot-radio {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 1px solid var(--luna-field-border, #7f9db9);
  background: var(--luna-field-bg, #fff);
  cursor: pointer;
}
.slot-radio:has(input:checked) {
  background: var(--luna-select-bg, #316ac5);
  color: var(--luna-select-fg, #fff);
}
.slot-radio:has(input:focus-visible) { outline: 1px dotted currentColor; outline-offset: 1px; }
/* raised XP button look */
.slot-btn,
button.xp-button {
  display: inline-block;
  padding: 3px 12px;
  min-width: 70px;
  font-family: var(--font-ui);
  font-size: var(--text-ui);
  color: var(--ink);
  background: linear-gradient(to bottom, oklch(99% 0 0) 0%, var(--mist-92) 100%);
  border: 1px solid var(--shadow);
  border-radius: 0;
  cursor: pointer;
  /* raised bevel */
  box-shadow:
    inset 1px 1px 0 var(--highlight),
    inset -1px -1px 0 var(--shadow);
  font-variant-numeric: tabular-nums;
}
.slot-btn:hover,
button.xp-button:hover {
  background: linear-gradient(to bottom, oklch(99% 0.015 240) 0%, oklch(90% 0.03 240) 100%);
  border-color: var(--blue-65);
}
.slot-btn:active,
button.xp-button:active {
  background: linear-gradient(to bottom, oklch(88% 0.01 240), oklch(95% 0.005 240));
  box-shadow:
    inset 1px 1px 0 var(--shadow),
    inset -1px -1px 0 var(--highlight);
}
/* A slot is a LABEL around a native radio: the radio is the control (keyboard,
   form submission, required), the label wears the raised button. The radio stays
   in the accessibility tree and focusable, only visually collapsed. */
.slot-btn { position: relative; text-align: center; }
.slot-btn input {
  position: absolute; inset: 0; margin: 0;
  opacity: 0; pointer-events: none;
}
.slot-btn:has(input:focus-visible) { outline: 1px dotted var(--ink); outline-offset: -4px; }
/* the placeholder the build bakes: same markup, nothing to pick yet */
.slot-btn:has(input:disabled) {
  color: var(--ink-faint);
  cursor: default;
}
/* an island that could not load leaves its placeholder and says so */
.slot-failed { display: none; margin: 8px 0 0; font-size: var(--text-ui); }
[data-state="failed"] + .slot-failed { display: block; }
/* No scripts, no swap: hide the placeholder and keep only the noscript note. */
@media (scripting: none) {
  #coffee-slots[data-island] > :not(noscript) { display: none; }
  #coffee-slots[data-island] { height: auto; }
}
.slot-btn:has(input:checked) {
  background: linear-gradient(to bottom, var(--blue-95), var(--blue-65));
  color: oklch(100% 0 0);
  border-color: var(--blue-40);
  box-shadow:
    inset 1px 1px 0 var(--blue-95),
    inset -1px -1px 0 var(--blue-40);
  font-weight: bold;
  text-shadow: 1px 1px 0 oklch(20% 0.05 260 / 0.6);
}

/* primary submit — XP "default" button highlight */
button.xp-button.primary {
  font-weight: bold;
  background: linear-gradient(to bottom, oklch(95% 0.06 100) 0%, oklch(86% 0.08 95) 100%);
  border-color: oklch(50% 0.10 95);
}
button.xp-button.primary:disabled,
button.xp-button:disabled {
  color: var(--ink-faint);
  background: linear-gradient(to bottom, var(--grey-95), var(--grey-88));
  border-color: oklch(75% 0 0);
  cursor: not-allowed;
  text-shadow: none;
}

/* ── form ───────────────────────────────────────────────────────────── */
form.book {
  margin-top: 4px;
}
form.book .row {
  margin: 8px 0;
  display: grid;
  grid-template-columns: 110px 1fr;
  align-items: center;
  gap: 8px;
}
form.book .row.stacked {
  grid-template-columns: 1fr;
  gap: 4px;
}
form.book label {
  font-size: var(--text-ui);
  color: var(--ink);
}
form.book input[type="text"],
form.book input[type="email"],
form.book textarea {
  font-family: var(--font-ui);
  font-size: var(--text-body);
  padding: 3px 6px;
  background: oklch(100% 0 0);
  color: var(--ink);
  border: 1px solid var(--shadow);
  /* sunken (inset) — opposite of buttons */
  box-shadow:
    inset 1px 1px 0 oklch(70% 0.01 260),
    inset -1px -1px 0 oklch(100% 0 0);
  border-radius: 0;
  width: 100%;
}
form.book textarea { min-height: 5.5em; max-height: 40vh; resize: vertical; field-sizing: content; }  /* horizon: auto-grows with input, no JS */
form.book input:focus,
form.book textarea:focus {
  outline: none;
  border-color: var(--blue-65);
  box-shadow:
    inset 1px 1px 0 oklch(70% 0.01 260),
    inset -1px -1px 0 oklch(100% 0 0),
    0 0 0 1px var(--blue-95);
}
/* A refused field: the sunken box keeps its bevel and takes a red edge, and
   its message sits under it in the input's column (the last one, so it also
   lands right when the row collapses to one column on a phone). */
form.book [aria-invalid="true"] { border-color: var(--red-50); }
.field-error { grid-column: -2 / -1; margin: 0; font-size: var(--text-ui); color: var(--red-50); }
.xp-group > .field-error { margin-top: 6px; }
form.book .honeypot {
  position: absolute; left: -9999px; visibility: hidden;
}
form.book .actions {
  margin-top: 14px;
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

/* ── status banners (Outlook Express info bar) ──────────────────────── */
.banner {
  border: 1px solid oklch(75% 0.10 95);
  background: oklch(96% 0.06 100);
  padding: 8px 10px;
  font-size: var(--text-ui);
  margin: 12px 0;
  display: flex;
  gap: 8px;
  align-items: flex-start;
}
.banner::before { content: "ⓘ"; color: var(--blue-65); font-weight: bold; flex: 0 0 auto; }
.banner.success { border-color: oklch(70% 0.13 145); background: oklch(95% 0.06 145); }
.banner.success::before { content: "✓"; color: oklch(50% 0.18 145); }
.banner.warn   { border-color: oklch(70% 0.13 50);  background: oklch(95% 0.06 80); }
.banner.warn::before   { content: "!"; color: oklch(55% 0.18 50);  }
.banner.error  { border-color: oklch(60% 0.20 25);  background: oklch(94% 0.04 25); }
.banner.error::before  { content: "✕"; color: oklch(50% 0.22 25);  }

.empty {
  color: var(--ink-dim);
  font-style: italic;
  margin: 14px 0;
}

/* ── status bar (footer chrome) ─────────────────────────────────────── */
/* luna.css draws .xp-statusbar. This one sits at the foot of .content
   rather than the window's bottom edge, so it only spaces itself off the
   form and spreads its three facts across the width. */
.xp-statusbar { margin-top: 14px; justify-content: space-between; }

/* tighter on phones */
@media (max-width: 540px) {
  body { padding: 8px 4px 32px; }
  .content { padding: 10px 10px 12px; }
  form.book .row { grid-template-columns: 1fr; gap: 2px; }
  form.book label { font-size: var(--text-sm); color: var(--ink-dim); text-transform: uppercase; letter-spacing: 0.04em; }
}
`;

// OS-window geometry — emitted only under aadhar.sh/coffee, where /nav.js is
// same-origin and turns this into a real desktop window (Bliss wallpaper,
// taskbar, draggable + resizable) like the garage. Inlined so FIRST PAINT
// matches nav.js (no shell "pop" when the deferred desktop arrives).
// On the cal.aadhar.sh fallback /nav.js 404s, so this is skipped and the page
// stays a standalone centered window (degrades cleanly).
//
// It looks redundant, since luna.css carries every rule here (the 12px right
// gutter included, since 2026-09-30) and this page links luna render-blocking.
// It still earns its place, measured 2026-09-30: with only the gutter kept,
// `bun run cls --paths /coffee --hold none --runs 5` saw the form jump (0.0704,
// dy -554 dx -306) on 3 of 5 desktop loads, and with the block in place it saw
// none. Keep it until that reads clean without it.
//
// On the standalone host the window keeps the right padding .content gives it
// (18px, 10px on a phone) rather than luna's 12px gutter, so it names that
// padding in --axp-gutter, which is how any page opts out of the default.
const STANDALONE_GUTTER = `/*min*/
.window { --axp-gutter: 18px; }
@media (max-width: 540px) { .window { --axp-gutter: 10px; } }
`;
const SHELL_GEOMETRY = `/*min*/
html { height: 100dvh; overflow: hidden; }
body { min-height: 0; height: calc(100vh - 30px - env(safe-area-inset-bottom, 0px)); height: calc(100dvh - 30px - env(safe-area-inset-bottom, 0px));
  overflow: hidden; display: flex; flex-direction: column; align-items: center; padding: 8px; }
.window { flex: 0 1 auto; min-height: 0; max-height: 100%; display: flex; flex-direction: column; }
.window > .title-bar { flex: 0 0 auto; }
.window > .content { flex: 1 1 auto; min-height: 0; overflow: auto; }
`;

function shell(title, body, env, head = "") {
  const home = env.HOST_PUBLIC_URL || "https://aadhar.sh";
  // Under aadhar.sh/coffee, /nav.js is same-origin → join the desktop shell.
  // On the bare cal.aadhar.sh fallback it isn't, so stay a standalone window.
  const onShell = (env.BASE_PATH || "") === "/coffee";
  const fullTitle = `${env.HOST_NAME}/coffee/${title}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#2D78BD">
<link rel="preload" as="style" href="/luna.css">
<link rel="stylesheet" href="/luna.css">
<title>${esc(fullTitle)}</title>
<meta name="description" content="let's grab coffee or a bagel with ${esc(env.HOST_NAME)} in NYC. requests are reviewed by hand.">
<link rel="icon" type="image/svg+xml" href="/section-icons/coffee.svg">
${head}<style>:root{--font-caption:"Trebuchet MS",Verdana,Geneva,sans-serif;--font-ui:Tahoma,Verdana,Geneva,sans-serif;--font-mono:"Courier New",Menlo,Courier,monospace}${STYLES}${onShell ? SHELL_GEOMETRY : STANDALONE_GUTTER}</style>
</head>
<body>${onShell ? DESKTOP_TOP : ""}
<div class="window">
  <div class="title-bar">${onShell ? DESKTOP_HISTNAV : ""}
    <span class="title-text"><span class="icon" aria-hidden="true"></span>${esc(fullTitle)}</span>
    <span class="controls"
      ><span class="min" title="minimize" aria-hidden="true"></span
      >${
        onShell
          ? // nav.js wires max under /coffee; the standalone cal host loads no nav.js,
            // so there it stays an inert decoration rather than a dead button
            `<button type="button" class="max" title="maximize" aria-label="maximize"></button`
          : `<span class="max" title="maximize" aria-hidden="true"></span`
      }
      ><a class="close" href="${esc(home)}" title="close" aria-label="close, up to ${esc(env.HOST_NAME)}"></a
    ></span>
  </div>
  <main id="main" class="content">
    ${body}
    <div class="xp-statusbar">
      <span>← <a href="${esc(home)}">${esc(home.replace(/^https?:\/\//, ""))}</a></span>
      <span>page idea borrowed (with thanks) from <a href="https://jry.io/bagel" rel="external noopener">Jacob Young</a></span>
      <span>cloudflare workers · ${esc(env.HOST_TIMEZONE || "UTC").replace(/_/g, " ")}</span>
    </div>
  </main>
</div>${
    onShell
      ? `${DESKTOP_CHROME}
<script src="/nav.js" defer></script>`
      : ""
  }
</body>
</html>`;
}

// ── the booking page: a built shell plus a slots island ─────────────────────
// Since 2026-09-30 GET /coffee is a BUILT document: build.ts step 5b bakes
// bookingPage(env) into coffee.html, so the shell (chrome, ~300 lines of CSS,
// the lede, the whole form) ships as a q11 twin with a dcz delta, an ETag and
// hashed CSP. The open slots are the one part that moves, and they arrive from
// SLOTS_PATH as an island (src/worker/lib/island.ts), rendered per request by
// slotsFragment() and edge-cached for 30 seconds the way the whole page used
// to be.
//
// Slots are native radios. They sit OUTSIDE <form id="bookform"> (the island
// mounts in the "Available slots" group above it), so each carries
// form="bookform", and a checked one posts as `start` with no script at all.
// They used to be <button type="button">s wired by a script that copied the
// pick into a hidden input, which meant no booking without JavaScript and a
// click handler that could never reach buttons arriving after load.
export const SLOTS_PATH = "/slots.html";
// The no-script door: the same page with the live slots rendered inline, since
// a reader without scripts never gets the island swapped in.
export const PICK_PATH = "/pick";

// Optional sugar, and the page books without it: relabel the submit button
// "request Tue, Oct 6, 10:00 AM" when a slot is picked. Delegated on document,
// so it reaches radios the island injects after this script ran, and re-read on
// pageshow, so a back-navigation that restores a checked radio relabels too.
//
// It stays a CONSTANT. The timezone arrives as `data-tz` on the submit button,
// escaped by esc(), and the script reads it from there, so nothing is ever
// interpolated into script text. It used to be `timeZone: ${JSON.stringify(tz)}`,
// which CodeQL flags (js/bad-code-sanitization) and rightly: JSON.stringify
// escapes neither `</script>` nor U+2028, so it is not a sanitizer for a script
// context. It is written compact because the cal.aadhar.sh fallback and the
// no-script page ship it unbuilt; the baked page is minified again anyway. No
// backticks inside, because one would end this template literal (gotcha 19).
const RELABEL_SCRIPT = `(function(){function u(t){var b=document.getElementById("submit");if(!b||!t||t.name!=="start"||t.type!=="radio"||!t.checked)return;b.textContent="request "+new Date(parseInt(t.value,10)).toLocaleString("en-US",{timeZone:b.dataset.tz,weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}document.addEventListener("change",function(e){u(e.target)});addEventListener("pageshow",function(){u(document.querySelector('input[name="start"]:checked'))})})()`;

// The placeholder model (island rule 1): the SAME renderer draws it, so the
// swap changes values rather than markup. Five days of eight is about what a
// real fortnight shows above the fold; the form below scrolls inside the window.
const PENDING_DAYS = 5;
const PENDING_PER_DAY = 8;

// ONE FORMATTER PER ZONE AND SHAPE, reused, as availability.ts does for its
// arithmetic. toLocaleDateString and toLocaleTimeString build a fresh
// Intl.DateTimeFormat on every call, about 33 µs each under node, and a slot
// listing made two per slot: 8 ms of the 18 ms /coffee/slots.html cost on a
// cold isolate (a CPU sweep, 2026-10-08). A cached formatter's format() is the
// same string by spec, since both shapes name their own fields and so take no
// defaults; cal/test/templates.test.ts holds the two together across both
// 2026 New York transitions.
const SLOT_LABELS = new Map<string | undefined, { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();
export function slotLabels(tz: string | undefined) {
  let l = SLOT_LABELS.get(tz);
  if (!l) {
    l = {
      day: new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric" }),
      time: new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }),
    };
    SLOT_LABELS.set(tz, l);
  }
  return l;
}

type SlotModel = { pending: true } | { slots: { start: number; end: number }[]; picked?: number; invalid?: boolean };

/** The slot listing, live or placeholder. The island body, and the inline list
 *  on the no-script page. */
export function renderSlotList(model: SlotModel, env) {
  if ("pending" in model) {
    const day = `
        <div class="xp-day-label">…</div>
        <ul class="slots">${`<li><label class="slot-btn"><input type="radio" disabled><span>…</span></label></li>`.repeat(PENDING_PER_DAY)}</ul>`;
    return day.repeat(PENDING_DAYS);
  }
  // Slots bucketed by day label, so the keys are dates the feed supplied.
  const labels = slotLabels(env.HOST_TIMEZONE);
  const groups: Record<string, any[]> = {};
  for (const s of model.slots) {
    const dayKey = labels.day.format(s.start);
    (groups[dayKey] = groups[dayKey] || []).push(s);
  }
  if (Object.keys(groups).length === 0) {
    return `<p class="empty">no open slots in the next ${esc(env.MAX_LOOKAHEAD_DAYS)} days. try again next week, or write to <a href="mailto:${esc(env.HOST_EMAIL)}">${esc(env.HOST_EMAIL)}</a>.</p>`;
  }
  // A refused slot puts focus on the first radio, the way autofocus lands on
  // the first refused field in the form.
  let focus = "invalid" in model && model.invalid;
  return Object.entries(groups)
    .map(
      ([day, list]) => `
        <div class="xp-day-label">${esc(day)}</div>
        <ul class="slots">${list
          .map((s) => {
            const t = labels.time.format(s.start);
            // `required` on the group is what the browser checks on submit; the
            // aria-label names the day too, since the visible label is only the time.
            const picked = "picked" in model && model.picked === s.start ? " checked" : "";
            const invalid = "invalid" in model && model.invalid ? ` aria-invalid="true" aria-describedby="start-error"${focus ? " autofocus" : ""}` : "";
            focus = false;
            return `<li><label class="slot-btn"><input type="radio" name="start" value="${esc(s.start)}" form="bookform" required aria-label="${esc(day)}, ${esc(t)}"${picked}${invalid}><span>${esc(t)}</span></label></li>`;
          })
          .join("")}</ul>`,
    )
    .join("");
}

/** The island body at SLOTS_PATH: a fragment, never a document. */
export function slotsFragment(slots, env) {
  return renderSlotList({ slots }, env);
}

/** The booking page. With no slots it is the shell build.ts bakes, the slot
 *  list an island; with slots (the no-script page) they render inline. */
/** What a refused POST /book sends back: the fields as typed, and a message
 *  for each one that stopped it. `start` is the slot. */
export type BookingAnswers = {
  values: { name?: string; email?: string; area?: string; topic?: string; start?: number };
  errors: Partial<Record<"name" | "email" | "topic" | "start", string>>;
};
const FIELD_ORDER = ["start", "name", "email", "topic"] as const;

export function bookingPage(env, opts: { slots?: { start: number; end: number }[]; answers?: BookingAnswers } = {}) {
  const base = env.BASE_PATH || "";
  const slotsUrl = `${base}${SLOTS_PATH}`;
  const pickUrl = `${base}${PICK_PATH}`;
  const slots = Array.isArray(opts.slots) ? opts.slots : null;
  const inline = slots !== null;
  // A refused request comes back as this same page with what was typed still
  // in it, and each field at fault marked invalid and pointed at its message.
  // It used to be a separate error page whose "try again" link reloaded an
  // empty form, so a slip in the email cost the whole topic paragraph.
  const values = opts.answers?.values ?? {};
  const errors = opts.answers?.errors ?? {};
  const first = FIELD_ORDER.find((k) => errors[k]);
  const invalid = (key: keyof BookingAnswers["errors"]) =>
    errors[key] ? ` aria-invalid="true" aria-describedby="${key}-error"${first === key ? " autofocus" : ""}` : "";
  const message = (key: keyof BookingAnswers["errors"]) => (errors[key] ? `<p class="field-error" id="${key}-error">${esc(errors[key])}</p>` : "");
  const problems = FIELD_ORDER.filter((k) => errors[k]).length;

  const slotsIsland = island({
    id: "coffee-slots",
    url: slotsUrl,
    placeholder: unsafeHtml(renderSlotList({ pending: true }, env)),
    fallback: unsafeHtml(
      `<p class="xp-meta">scripts are off, so the open slots can't load into this page. <a href="${esc(pickUrl)}">see them on a plain page</a>, where the form works without scripts.</p>`,
    ),
  });
  const slotMarkup = slots
    ? `<div id="coffee-slots">${renderSlotList({ slots, picked: values.start, invalid: !!errors.start }, env)}</div>${message("start")}`
    : `${slotsIsland.mount.html}
      <p class="slot-failed">couldn't load the open slots just now. <a href="${esc(pickUrl)}">see them on a plain page</a>, or write to <a href="mailto:${esc(env.HOST_EMAIL)}">${esc(env.HOST_EMAIL)}</a>.</p>`;

  const body = `
    <h1>Let's grab coffee or a bagel</h1>
    <p class="lead">if you're in NYC and working on something interesting, pick a slot below. i confirm every request by hand, so nothing lands on your calendar until you see the confirmation email.</p>
    ${problems ? `<div class="banner error"><div>${problems === 1 ? "one thing" : `${problems} things`} to fix before this can send. each is marked below, and everything you typed is still here.</div></div>` : ""}

    <div class="xp-group">
      <span class="legend">Available slots</span>
      <p class="xp-meta">times shown in ${esc((env.HOST_TIMEZONE || "UTC").replace(/_/g, " "))}. scroll the list for later days.</p>
      ${slotMarkup}
    </div>

    <!-- No novalidate: the slot radios carry required, so the browser refuses a
         submit with no slot picked and points at the list, with or without
         scripts. The server re-checks every field and the slot itself either way,
         so the browser check only saves a round trip. -->
    <form class="book" id="bookform" method="POST" action="${esc(base)}/book">
      <div class="xp-group">
        <span class="legend">Your info</span>

        <!-- Field tips, the XP ToolTip-control shape: what the box wants, said
             before you get it wrong. /nav.js re-draws these in Luna on hover and
             on keyboard focus; with JS off they stay ordinary title tooltips. -->
        <div class="row">
          <label for="name">Name</label>
          <input type="text" id="name" name="name" required maxlength="100" autocomplete="name"
                 title="The name that goes on the invite." value="${esc(values.name ?? "")}"${invalid("name")}>
          ${message("name")}
        </div>
        <div class="row">
          <label for="email">Email</label>
          <input type="email" id="email" name="email" required maxlength="200" autocomplete="email"
                 title="Where the invite lands. Nothing else is sent here." value="${esc(values.email ?? "")}"${invalid("email")}>
          ${message("email")}
        </div>
        <div class="row">
          <label for="area">Where in NYC?</label>
          <input type="text" id="area" name="area" maxlength="120" autocomplete="off"
                 list="nyc-areas"
                 title="Roughly where you'll be coming from, so I can pick somewhere near you."
                 placeholder="west village, bushwick, midtown…" value="${esc(values.area ?? "")}">
          <!-- A datalist, not a select. The suggestions cover the common answers
               without refusing the ones a five-borough dropdown would have to
               drop; the field stays free text either way. -->
          <datalist id="nyc-areas">
            ${[
              "Lower East Side",
              "East Village",
              "West Village",
              "SoHo",
              "Tribeca",
              "Chelsea",
              "Flatiron",
              "Midtown",
              "Upper West Side",
              "Upper East Side",
              "Harlem",
              "Williamsburg",
              "Greenpoint",
              "Bushwick",
              "Bed-Stuy",
              "Park Slope",
              "Dumbo",
              "Long Island City",
              "Astoria",
              "Jersey City",
            ]
              .map((a) => `<option value="${esc(a)}"></option>`)
              .join("")}
          </datalist>
        </div>
        <div class="row stacked">
          <label for="topic">What would you like to talk about?</label>
          <textarea id="topic" name="topic" required maxlength="1000"
                    title="This is what I read before saying yes, so specific beats generic."
                    placeholder="A sentence or two. Specific beats generic."${invalid("topic")}>${esc(values.topic ?? "")}</textarea>
          ${message("topic")}
        </div>

        <input type="text" name="website" class="honeypot" tabindex="-1" autocomplete="off" aria-hidden="true">

        <div class="actions">
          <button type="submit" class="xp-button primary" id="submit" data-tz="${esc(env.HOST_TIMEZONE || "UTC")}">send request</button>
        </div>
      </div>
    </form>

    <script>${RELABEL_SCRIPT}</script>
    ${inline ? "" : islandScript().html}
  `;

  return shell("Coffee or a bagel", body, env, shareCard(env) + (inline ? "" : slotsIsland.head.html));
}

// The unfurl card. Absolute URLs on the canonical host, since a crawler reading
// the cal.aadhar.sh fallback has no other way to find the image. The image is
// captured by tools/photos/gen-og-cards.ts (OG_ONLY=coffee).
function shareCard(env) {
  const home = env.HOST_PUBLIC_URL || "https://aadhar.sh";
  const img = `${home}/og/coffee.jpg`;
  return `<meta property="og:type" content="website">
<meta property="og:site_name" content="aadhar.sh">
<meta property="og:title" content="Let's grab coffee or a bagel">
<meta property="og:description" content="Pick an open slot to meet ${esc(env.HOST_NAME)} in NYC. Requests are reviewed by hand.">
<meta property="og:url" content="${esc(home)}/coffee">
<meta property="og:image" content="${esc(img)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="A Windows XP window titled Let's grab coffee or a bagel, listing open time slots as buttons, on the Bliss desktop.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(img)}">
`;
}

export function successPage(env) {
  const body = `
    <h1>Request sent</h1>
    <div class="banner success">
      <div>
        <strong>thanks for writing.</strong> you should hear back from
        <strong>${esc(env.HOST_NAME)}</strong> within a day or two, usually faster.
      </div>
    </div>
    <p>if approved, you'll get a calendar invite at the email you provided.
       if declined, you'll get a short note.</p>
    <div class="banner warn">
      <div>nothing's on your calendar yet. don't block the time until you see the confirmation email.</div>
    </div>
  `;
  return shell("Request sent", body, env);
}

export function confirmedPage(booking, env, already, locationUrl?: string, manage: { reschedule?: string; cancel?: string } = {}) {
  const when = new Date(booking.start).toLocaleString("en-US", {
    timeZone: env.HOST_TIMEZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const title = already ? "Already confirmed" : "Confirmed";
  const body = `
    <h1>${title}</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;<br>
         <strong>${esc(when)}</strong></p>
      <p class="xp-meta">topic: ${esc(booking.topic)}</p>
    </div>
    <div class="banner success">
      <div>${already ? "you've already approved this booking." : "invite sent to the requester. you've been cc'd."}</div>
    </div>
    ${
      locationUrl
        ? `<p>${
            booking.location
              ? `it's at <strong>${esc(booking.location)}</strong> (<a href="${esc(locationUrl)}">change the spot</a>).`
              : `<a href="${esc(locationUrl)}">set the spot</a> whenever you know it. this same link keeps working afterwards.`
          }</p>`
        : ""
    }
    ${
      manage.reschedule || manage.cancel
        ? `<p class="xp-meta">
      ${manage.reschedule ? `<a href="${esc(manage.reschedule)}">move it</a>` : ""}
      ${manage.reschedule && manage.cancel ? " &middot; " : ""}
      ${manage.cancel ? `<a href="${esc(manage.cancel)}">cancel</a>` : ""}
      &mdash; both mail ${esc(booking.name)}. these links keep working.
    </p>`
        : ""
    }
    <!-- A plain link, NOT class="xp-button". The rule up in STYLES is qualified
         to the button ELEMENT, so an anchor carrying that class inherits none of
         the bevel and ships as unstyled blue text. Widening that selector is a
         change to every cal page and is not what this feature needed.
         (No backticks in this comment: it sits inside a JS template literal and
         one would end the string mid-file. Gotcha 19.) -->
  `;
  return shell(title, body, env);
}

// The host's form for naming the venue. Deliberately one field: the time is
// already settled by the slot picker and the guest has accepted it, so a form
// that could also move the clock would turn a low-stakes edit into one that
// re-opens the negotiation.
export function locationPage(booking, env, action, sig) {
  const when = new Date(booking.start).toLocaleString("en-US", {
    timeZone: env.HOST_TIMEZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const live = booking.status === "confirmed";
  const body = `
    <h1>${booking.location ? "Change the spot" : "Set the spot"}</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;<br>
         <strong>${esc(when)}</strong></p>
      ${booking.area ? `<p class="xp-meta">they're around: ${esc(booking.area)}</p>` : ""}
    </div>
    <form class="book" method="POST" action="${esc(action)}">
      <input type="hidden" name="t" value="${esc(booking.id)}">
      <input type="hidden" name="sig" value="${esc(sig)}">
      <div class="xp-group">
        <span class="legend">Where</span>
        <div class="row stacked">
          <label for="location">Place and address</label>
          <input type="text" id="location" name="location" maxlength="200" required
                 value="${esc(booking.location || "")}"
                 title="Goes straight onto the calendar entry, so write it the way a maps app wants it."
                 placeholder="Devoción, 25 E 20th St">
        </div>
        <div class="actions">
          <button type="submit" class="xp-button primary">${live ? "save and send the update" : "save"}</button>
        </div>
      </div>
    </form>
    <div class="banner ${live ? "" : "warn"}">
      <div>${
        live
          ? "this rewrites the calendar entry they already have, in place. no second invite, nothing to re-accept."
          : "not approved yet, so nothing is mailed. this rides out on the invite when you approve."
      }</div>
    </div>
  `;
  return shell(booking.location ? "Change the spot" : "Set the spot", body, env);
}

export function locationSavedPage(booking, env, mailed) {
  const body = `
    <h1>Saved</h1>
    <div class="xp-group">
      <span class="legend">Where</span>
      <p><strong>${esc(booking.location)}</strong></p>
    </div>
    <div class="banner success">
      <div>${
        mailed
          ? `update sent to ${esc(booking.email)}. their calendar entry moves itself; you've been cc'd.`
          : "stored. it goes out with the invite when you approve this booking."
      }</div>
    </div>
  `;
  return shell("Saved", body, env);
}

// The host's form for MOVING a confirmed booking. Native radios, which the public
// page adopted on 2026-09-30 for the same reason this page had them first: it
// ships no script, and a picker that needed one would render as a list of dead
// buttons in the one place the host is least able to debug it.
export function reschedulePage(booking, env, action, sig, slots) {
  const when = new Date(booking.start).toLocaleString("en-US", {
    timeZone: env.HOST_TIMEZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const live = booking.status === "confirmed";

  const labels = slotLabels(env.HOST_TIMEZONE);
  const groups: Record<string, any[]> = {};
  for (const sl of slots) {
    const dayKey = labels.day.format(sl.start);
    (groups[dayKey] = groups[dayKey] || []).push(sl);
  }

  // The booking's CURRENT slot is held by this very booking, so it is absent
  // from the open list by construction and there is no same-slot no-op to guard.
  const picker =
    Object.keys(groups).length === 0
      ? `<p class="empty">nothing open in the next ${esc(env.MAX_LOOKAHEAD_DAYS)} days. cancel instead, or wait for the window to roll forward.</p>`
      : Object.entries(groups)
          .map(
            ([day, list]) => `
        <div class="xp-day-label">${esc(day)}</div>
        <ul class="slots">
          ${list
            .map((sl) => {
              const t = labels.time.format(sl.start);
              return `<li><label class="slot-radio">
              <input type="radio" name="start" value="${sl.start}" required> ${esc(t)}
            </label></li>`;
            })
            .join("")}
        </ul>
      `,
          )
          .join("");

  const body = `
    <h1>Move it</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;<br>
         currently <strong>${esc(when)}</strong></p>
      ${booking.location ? `<p class="xp-meta">at ${esc(booking.location)}</p>` : ""}
    </div>
    <form class="book" method="POST" action="${esc(action)}">
      <input type="hidden" name="t" value="${esc(booking.id)}">
      <input type="hidden" name="sig" value="${esc(sig)}">
      <div class="xp-group">
        <span class="legend">New time</span>
        <p class="xp-meta">times shown in ${esc((env.HOST_TIMEZONE || "UTC").replace(/_/g, " "))}.</p>
        ${picker}
        ${
          slots.length
            ? `<div class="actions">
          <button type="submit" class="xp-button primary">${live ? "move it and send the update" : "move it"}</button>
        </div>`
            : ""
        }
      </div>
    </form>
    <div class="banner ${live ? "" : "warn"}">
      <div>${
        live
          ? "this rewrites the entry they already have, in place, at the new time. no second invite, nothing to re-accept."
          : "not approved yet, so nothing is mailed. the new time rides out on the invite when you approve."
      }</div>
    </div>
  `;
  return shell("Move it", body, env);
}

export function rescheduledPage(booking, env, mailed) {
  const when = new Date(booking.start).toLocaleString("en-US", {
    timeZone: env.HOST_TIMEZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const body = `
    <h1>Moved</h1>
    <div class="xp-group">
      <span class="legend">New time</span>
      <p><strong>${esc(when)}</strong></p>
    </div>
    <div class="banner success">
      <div>${
        mailed
          ? `update sent to ${esc(booking.email)}. their entry moves itself, and the old slot is open again.`
          : "stored. it goes out with the invite when you approve this booking."
      }</div>
    </div>
  `;
  return shell("Moved", body, env);
}

// Cancelling is the one host action that destroys something the guest is
// already holding, so it asks. The GET carries the same signature the POST does
// and changes nothing on its own, which is what makes a confirm step honest
// rather than decorative: opening the link is safe.
export function cancelPage(booking, env, action, sig) {
  const when = new Date(booking.start).toLocaleString("en-US", {
    timeZone: env.HOST_TIMEZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const body = `
    <h1>Cancel this?</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;<br>
         <strong>${esc(when)}</strong></p>
      ${booking.location ? `<p class="xp-meta">at ${esc(booking.location)}</p>` : ""}
      <p class="xp-meta">topic: ${esc(booking.topic)}</p>
    </div>
    <form class="book" method="POST" action="${esc(action)}">
      <input type="hidden" name="t" value="${esc(booking.id)}">
      <input type="hidden" name="sig" value="${esc(sig)}">
      <div class="actions">
        <button type="submit" class="xp-button primary">cancel it and tell them</button>
      </div>
    </form>
    <div class="banner warn">
      <div>this withdraws the entry from their calendar and frees the slot. it
           cannot be undone from here: they would have to book again.</div>
    </div>
  `;
  return shell("Cancel this?", body, env);
}

export function cancelledPage(booking, env) {
  const body = `
    <h1>Cancelled</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;</p>
    </div>
    <div class="banner">
      <div>withdrawn and mailed to ${esc(booking.email)}. the slot is open again.
           your own copy may need deleting by hand.</div>
    </div>
  `;
  return shell("Cancelled", body, env);
}

export function declinedPage(booking, env, already) {
  const title = already ? "Already declined" : "Declined";
  const body = `
    <h1>${title}</h1>
    <div class="xp-group">
      <span class="legend">Booking</span>
      <p><strong>${esc(booking.name)}</strong> &lt;${esc(booking.email)}&gt;</p>
    </div>
    <div class="banner">
      <div>${already ? "you've already declined this booking." : "polite decline sent. the slot is free again."}</div>
    </div>
  `;
  return shell(title, body, env);
}

// What an approve or decline link shows when it lost the race to settle the
// booking: the status the loser re-read, whichever link was clicked.
export function settledPage(booking: Booking, env, locationUrl?: string, manage: { reschedule?: string; cancel?: string } = {}) {
  switch (booking.status) {
    case "confirmed":
      return confirmedPage(booking, env, /*already=*/ true, locationUrl, manage);
    case "declined":
      return declinedPage(booking, env, /*already=*/ true);
    case "expired":
      return shell(
        "Expired",
        `<h1>Expired</h1><div class="banner"><div>this request timed out before anyone answered it, so the slot went back on offer.</div></div>`,
        env,
      );
    case "cancelled":
      return shell("Cancelled", `<h1>Cancelled</h1><div class="banner"><div>this coffee was cancelled, and ${esc(booking.name)} was told.</div></div>`, env);
    case "pending":
      // The write that beat this link hasn't reached this read yet (KV is
      // eventually consistent), so a second click lands on the settled record.
      return errorPage("this booking is still settling. open the link again in a minute.", env);
  }
}

export function errorPage(message, env) {
  const base = env.BASE_PATH || "";
  const body = `
    <h1>Error</h1>
    <div class="banner error"><div>${esc(message)}</div></div>
    <p><a href="${esc(base) || "/"}">← try again</a></p>
  `;
  return shell("Error", body, env);
}
