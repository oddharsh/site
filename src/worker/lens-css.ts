// lens-css.ts — Luna XP stylesheet for the /lens shell.
// Two contract-pinned rules (.lx-level-note and --green-95) stay in lens.ts.

export const LENS_SHELL_CSS = `/*min*/
h1 { font-size:var(--text-lg); margin:0 0 2px; }
.lx-lede { margin:0 0 10px; color:var(--ink-soft); font-size:var(--text-ui); }
.lx-lede a { color:var(--link); }

/* glossary terms. A dotted underline has meant "this word carries a definition"
   since IE rendered <abbr> that way, so the affordance is both period-correct
   and the one a modern reader still knows. text-decoration rather than a border
   so it wraps with the word. The surface is hover-only (hoist.js bails on touch),
   which is why the markup is <abbr>: the title attribute is the honest fallback
   and screen readers announce it either way. */
.lx-term { text-decoration:underline dotted oklch(60% 0.09 258); text-underline-offset:2px; text-decoration-thickness:1px; cursor:help; }
.lx-term:focus-visible { outline:1px dotted var(--link); outline-offset:2px; }

/* the definition surface. XP's info tip: pale yellow, hairline black border, one
   hard offset shadow. Cursor-following, so it hard-snaps (no transition on the
   transform) and clamps against its own size against the viewport, exactly like
   the homepage's .xp-tooltip. /lens keeps its route-specific .lx-tip rules here;
   luna.css carries the shared homepage island under its own class. */
.lx-tip { position:fixed; inset:auto; top:0; left:0; margin:0; padding:6px 9px; max-width:290px; z-index:10000; pointer-events:none; display:none;
  transform:translate(clamp(4px, calc(var(--x) + 16px), calc(100vw - 100% - 8px)), clamp(4px, calc(var(--y) + 16px), calc(100vh - 100% - 8px)));
  font:11px/1.5 var(--font-ui); color:var(--ink); background:var(--row-hover); border:1px solid oklch(15% 0 0); box-shadow:2px 2px 0 oklch(15% 0 0 / .15); }
.lx-tip b { display:block; margin-bottom:2px; font-family:var(--font-caption); font-size:11.5px; color:oklch(33% 0.10 263); }
.lx-tip i { display:block; margin-top:4px; font-style:normal; color:var(--grey-42); }
.lx-tip.anchored { position-anchor:--lx-tip; position-area:bottom span-right; top:auto; left:auto; transform:none; margin:6px 0 0; position-try-fallbacks:flip-block,flip-inline; }
@supports selector(:popover-open){
  .lx-tip:popover-open { display:block; }
  .lx-tip.anchored:popover-open { transition:opacity var(--xp-transition-fade); }
  @starting-style { .lx-tip.anchored:popover-open { opacity:0; } }
}
@media (prefers-reduced-motion:reduce){ .lx-tip.anchored:popover-open { transition:none; } }

/* IE6 address bar */
.lx-addr { display:flex; align-items:center; gap:6px; background:var(--surface-desktop); border:1px solid oklch(72% 0.03 250); border-radius:3px; padding:5px 6px; }
.lx-addr-label { font-size:var(--text-xs); color:var(--ink-quiet); padding:0 2px; }
.lx-globe { width:15px; height:15px; flex:0 0 auto; border-radius:50%; background:radial-gradient(circle at 35% 30%, oklch(78% 0.13 230), oklch(48% 0.16 250)); box-shadow:inset 0 0 0 1px oklch(100% 0 0 / .4); }
.lx-url { flex:1 1 auto; min-width:0; font-family:var(--font-mono); font-size:var(--text-ui); padding:3px 6px; border:2px solid; border-color:oklch(55% 0 0) oklch(85% 0 0) oklch(85% 0 0) oklch(55% 0 0); background:#fff; color:oklch(25% 0.02 255); }
.lx-url:focus { outline:1px dotted var(--link); }
.lx-go, .lx-seg, .lx-tab, .lx-chip { font-family:var(--font-ui); cursor:pointer; }
.lx-go { font-size:var(--text-sm); font-weight:bold; padding:3px 14px; color:var(--ink); background:linear-gradient(180deg,#fdfdfd,#dcdcd2); border:1px solid; border-color:#fff var(--ink-quiet) var(--ink-quiet) #fff; border-radius:3px; }
.lx-go:active { border-color:var(--ink-quiet) #fff #fff var(--ink-quiet); }

/* example buttons. These are real <button>s, so they carry the same raised
   bevel as .lx-go above (light top-left, dark bottom-right, inverted on
   :active) rather than the flat 10px pill they used to be — which made them the
   only clickable thing on this page that didn't look pressable. Lighter weight
   than .lx-go on purpose: these are suggestions, that one is the action. */
.lx-chips { display:flex; align-items:center; flex-wrap:wrap; gap:5px; margin:7px 0 9px; }
.lx-chips-label { font-size:var(--text-xs); color:var(--grey-48); }
/* 4px vertical padding, not 2px, puts these at 24px tall. XP's own command
   button was 50x14 dialog units = 75x23px at 8pt Tahoma, so the period-correct
   number was already a pixel off WCAG 2.5.8's 24px floor and these were four
   under it. Rounding up to 24 is closer to Luna than what was here. */
.lx-chip { font-size:var(--text-xs); padding:4px 9px; color:var(--ink); background:linear-gradient(180deg,#fdfdfd,#e6e6dd); border:1px solid; border-color:#fff var(--ink-quiet) var(--ink-quiet) #fff; border-radius:3px; }
.lx-chips a.lx-chip { display:inline-block; text-decoration:none; }
@media (hover: hover) and (pointer: fine) {.lx-chip:hover { background:linear-gradient(180deg,#fff,#efefe7); }}
.lx-chip:active { border-color:var(--ink-quiet) #fff #fff var(--ink-quiet); }
/* the interaction chip row, sunk so it reads as a control strip rather than
   another finding in the report it sits above. */
.lx-browser-do { margin:8px 0 10px; padding:8px 9px; background:var(--row-alt); border:1px solid; border-color:var(--ink-faint) #fff #fff var(--ink-faint); }
.lx-browser-do .lx-chips { margin:6px 0 0; }
/* Two shots side by side, stacking under the pane's own narrow width rather
   than at a viewport breakpoint: this pane is a third of the page in Compare
   and the whole of it in Browser. */
.lx-shot-pair { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:8px; }
.lx-shot-pair figure { margin:0; }
.lx-shot-pair figcaption { font-size:var(--text-micro); color:var(--ink-quiet); margin-top:3px; text-align:center; }

/* toolbar: the view switcher stands alone now that the lens tabs live inside
   the Machine pane. The two controls answer different questions (what am I
   looking at vs which report), so they no longer share a row to be confused in. */
.lx-toolbar { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-top:4px; }
.lx-view { display:inline-flex; flex-wrap:wrap; max-width:100%; }
.lx-seg { font-size:var(--text-xs); padding:3px 11px; color:var(--grey-28); background:linear-gradient(180deg,#fbfbfb,#e3e3da); border:1px solid oklch(55% 0 0); border-right-width:0; }
@media (max-width:420px){ .lx-seg { padding-inline:7px; } }
@media (max-width:340px){ .lx-seg { padding-inline:4px; } }
.lx-seg:first-child { border-radius:3px 0 0 3px; }
.lx-seg:last-child { border-right-width:1px; border-radius:0 3px 3px 0; }
.lx-seg.is-on { color:#fff; background:linear-gradient(180deg, oklch(58% 0.15 255), oklch(44% 0.18 257)); }
/* Delta's switch count. Delta is the one stateful view; amber is already its
   "simulation" color, so the seg wears an amber count while switches are on. */
.lx-seg-n { display:inline-block; margin-left:5px; padding:0 5px; border-radius:7px; font:bold var(--text-3xs) var(--font-mono); color:#fff; background:oklch(60% 0.16 50); vertical-align:1px; }
.lx-seg-n:empty { display:none; }

/* lens tabs, inside the Machine pane between its header and body. In Compare
   the pane is ~310px wide and six tabs need more, so the strip wraps to two
   rows — the XP property-sheet compromise, and period-correct because of it.
   In full Machine view the pane is wide enough for a single row. */
.lx-lenses { display:flex; flex-wrap:wrap; gap:2px; padding:5px 6px 0; background:var(--surface-desktop); border-bottom:1px solid oklch(70% 0.03 250); }
.lx-tab { font-size:var(--text-micro); padding:4px 9px 5px; color:oklch(35% 0.04 255); background:linear-gradient(180deg, var(--mist-96), var(--slate-88)); border:1px solid oklch(60% 0.05 250); border-bottom:none; border-radius:4px 4px 0 0; position:relative; top:1px; }
.lx-tab.is-on { color:oklch(33% 0.10 263); font-weight:bold; background:#fff; }
/* Delta ignores the lens (it runs its own narrative), so the strip hides there.
   Human and Browser hide the whole Machine pane, taking the tabs with it. */
.lx-panes.is-delta .lx-lenses { display:none; }
/* The machine pane scrolls as ONE column rather than pinning a fixed header
   over a scrolling body: the static half is now the whole briefing and is far
   too tall to hold open above the fold. The tab strip goes sticky instead, so
   it pins to the top of the pane once you reach it and the lens report under it
   always has its own controls in view. */
.lx-machine-scroll { flex:1 1 auto; min-height:0; overflow:auto; display:flex; flex-direction:column; }
.lx-machine-scroll > .lx-body { flex:0 0 auto; overflow:visible; }
.lx-machine-scroll > .lx-lenses { position:sticky; top:0; z-index:3; }
/* Compare puts three panes side by side and the shortest must scroll to match
   the tallest, which is what the wrapper's own overflow buys. Alone in the
   window, the pane is as tall as its content and that overflow never engages,
   so it would only CLIP the sticky strip to a box already fully in view.
   Handing those two views the page's scrollport instead is what makes the tabs
   pin at the top of the window while the lens report runs under them. */
.lx-panes.is-machine .lx-machine-scroll, .lx-panes.is-delta .lx-machine-scroll { overflow:visible; }
/* Everything above the tabs: the score strip, the agent trace, and the machine
   briefing. Tinted and rule-separated so the split from the lens report reads
   as two halves of one pane rather than one long scroll. Empty in every view
   but Machine, and an empty slot must not leave a padded gap. */
.lx-machine-top { padding:9px 11px 14px; background:var(--row-alt); }
.lx-machine-top:empty { display:none; }
.lx-machine-top > .lx-sec:last-child { margin-bottom:9px; }
/* The strip carries the rule between the two halves, and paints its own
   background upward past its border box. Both exist for the pinned state: a
   scroll container paints content inside its padding, so the window's 18px
   band above a pinned strip showed the lens report sliding through it. The
   shadow covers that band, and in the strip's resting position it lands on the
   clearance the padding-bottom above reserves for it, reading as the tab bar's
   shoulder. */
.lx-panes.is-machine .lx-machine-scroll > .lx-lenses { border-top:1px solid oklch(84% 0.03 250); box-shadow:0 -22px 0 var(--surface-desktop); }

/* panes */
.lx-panes { display:flex; gap:8px; margin-top:8px; min-height:560px; }
.lx-panes.is-human .lx-pane-machine, .lx-panes.is-human .lx-pane-browser,
.lx-panes.is-machine .lx-pane-human, .lx-panes.is-machine .lx-pane-browser,
.lx-panes.is-browser .lx-pane-human, .lx-panes.is-browser .lx-pane-machine,
.lx-panes.is-delta .lx-pane-human, .lx-panes.is-delta .lx-pane-browser { display:none; }
.lx-pane { flex:1 1 0; min-width:0; display:flex; flex-direction:column; border:1px solid oklch(70% 0.03 250); border-radius:0 3px 3px 3px; background:#fff; }
.lx-pane-h { font-family:var(--font-caption); font-size:var(--text-micro); font-weight:bold; text-transform:uppercase; letter-spacing:.05em; color:#fff; background:linear-gradient(180deg, oklch(56% 0.12 252), oklch(45% 0.15 255)); padding:4px 8px; border-radius:0 2px 0 0; }
.lx-pane-human .lx-pane-h { background:linear-gradient(180deg, oklch(58% 0.06 150), oklch(46% 0.09 155)); }
.lx-pane-browser .lx-pane-h { background:linear-gradient(180deg, oklch(58% 0.10 205), oklch(45% 0.14 220)); }
.lx-body { flex:1 1 auto; overflow:auto; padding:10px 11px; }
/* Empty states name what this place is and what fills it, rather than only
   naming the action. "Paste a URL to compare the three surfaces" told a stranger
   the mechanic and none of the reason. First line is the instruction, the <span>
   is the payoff, deliberately quieter. */
.lx-empty { color:var(--ink-quiet); font-size:var(--text-ui); padding:18px 14px; text-align:center; text-wrap:pretty; }
.lx-empty span { display:block; max-width:34ch; margin:5px auto 0; font-size:var(--text-xs); line-height:1.5; color:var(--ink-faint); }
.lx-spin { color:var(--link); font-size:var(--text-sm); padding:18px 6px; text-align:center; }
.lx-idle-lens { max-width:620px; margin:22px auto; padding:16px 18px; border:1px solid oklch(78% 0.04 250); border-radius:4px; background:linear-gradient(180deg,#fff,var(--row-alt)); color:var(--slate-30); }
.lx-idle-kicker { color:oklch(46% 0.13 252); font:var(--text-xs) var(--font-ui); text-transform:uppercase; letter-spacing:.06em; }
.lx-idle-lens h3 { margin:4px 0 5px; color:oklch(33% 0.10 263); font: bold var(--text-lg) var(--font-caption); }
.lx-idle-lens p { margin:0 0 11px; line-height:1.45; }
.lx-idle-lens ul { margin:0 0 13px 18px; padding:0; line-height:1.5; }
.lx-idle-cta { padding:7px 9px; border-left:3px solid oklch(58% 0.15 255); background:oklch(95% 0.025 250); color:var(--ink-quiet); font-size:var(--text-xs); }
.lx-body.is-bleed { padding:0; }
.lx-frame { width:100%; height:100%; min-height:520px; border:0; display:block; background:#fff; }
.lx-shot { width:100%; height:auto; display:block; }
.lx-browser-shot { width:100%; height:auto; display:block; border:1px solid oklch(82% 0.04 210); background:#fff; }
.lx-fallback-note { font-size:var(--text-xs); color:oklch(42% 0.11 60); background:oklch(96% 0.045 92); border:1px solid oklch(82% 0.09 80); border-radius:3px; padding:5px 9px; margin:0 0 10px; }
/* Same note, recoloured for work still in flight. Amber says something went
   wrong; a snapshot that has not arrived YET has not. */
.lx-fallback-note.lx-pending { color:oklch(40% 0.10 255); background:var(--slate-96); border-color:oklch(80% 0.07 250); }
.lx-mode { font-family:var(--font-mono); font-size:var(--text-3xs); font-weight:normal; text-transform:none; letter-spacing:0; color:oklch(38% 0.09 150); background:#fff; border-radius:7px; padding:1px 7px; vertical-align:middle; }
.lx-mode-sub { font-weight:normal; text-transform:none; letter-spacing:0; opacity:.85; font-size:var(--text-2xs); }
.lx-browser-intro { padding:10px 9px; border:1px solid oklch(78% 0.06 210); background:linear-gradient(180deg,oklch(98% 0.015 210),oklch(94% 0.025 210)); color:oklch(31% 0.04 220); font-size:var(--text-xs); line-height:1.45; }
.lx-browser-intro b { color:oklch(34% 0.11 220); }
.lx-browser-run { margin-top:7px; border:1px solid oklch(52% 0.08 220); border-radius:3px; padding:3px 8px; background:linear-gradient(180deg,#fff,oklch(89% 0.025 210)); color:oklch(30% 0.08 220); font:var(--text-micro) var(--font-ui); cursor:pointer; }
@media (hover: hover) and (pointer: fine) {.lx-browser-run:hover { background:oklch(91% 0.05 210); }}
/* Reader lens. Reuses .lx-browser-run for the opt-in button (same affordance,
   same cost shape: one click spends a real fetch), so this adds only the intro
   block and the credit line. The credit is deliberately quieter than the data. */
.lx-reader-intro { padding:10px 9px; border:1px solid oklch(80% 0.05 95); background:linear-gradient(180deg,oklch(98% 0.02 95),oklch(95% 0.035 95)); color:oklch(32% 0.04 80); font-size:var(--text-xs); line-height:1.45; }
.lx-reader-intro b { color:oklch(36% 0.09 80); }
.lx-reader-credit { margin-top:6px; opacity:0.85; }
.lx-reader-credit a { color:oklch(42% 0.12 250); }
.lx-reader-recovery { list-style:none; margin:4px 0 7px; padding:0; display:grid; gap:4px; }
.lx-reader-recovery li { display:grid; grid-template-columns:minmax(120px,.8fr) minmax(150px,1.2fr); gap:8px; padding:5px 7px; border-left:3px solid oklch(70% 0.07 250); background:oklch(98% 0.01 250); font-size:var(--text-micro); }
.lx-reader-recovery b { color:oklch(35% 0.07 255); }
.lx-reader-recovery span { color:var(--ink-dim); }
/* Wire lens. Same opt-in affordance as Reader (.lx-browser-run), warmer hue so
   the two adjacent opt-in tabs are not mistaken for each other at a glance.
   The split bar is the one piece of chart on this page: two spans in a track,
   widths set inline from the percentage, because a 2-segment bar does not earn
   a charting anything and the numbers are printed beside it regardless. */
.lx-wire-intro { padding:10px 9px; border:1px solid oklch(78% 0.06 30); background:linear-gradient(180deg,oklch(98% 0.02 30),oklch(95% 0.04 30)); color:oklch(34% 0.05 25); font-size:var(--text-xs); line-height:1.45; }
.lx-wire-intro b { color:oklch(38% 0.11 25); }
.lx-wire-credit { margin-top:6px; opacity:0.85; }
/* ── the Tools lens: a catalogue that opens into a form per tool ──────────
   Sunken fields and a raised add button, the same Luna vocabulary the rest of
   the site uses for forms. The accordion is deliberate: the machine pane is
   ~310px wide in Compare, where the prototype's three columns do not fit. */
.lx-tools-intro { padding:10px 9px; border:1px solid oklch(78% 0.06 265); background:linear-gradient(180deg,oklch(98% 0.02 265),oklch(95% 0.04 265)); color:oklch(32% 0.05 260); font-size:var(--text-xs); line-height:1.45; }
.lx-tools-intro b { color:oklch(35% 0.11 262); }
.lx-tools-intro code { font-family:var(--font-mono); font-size:var(--text-micro); }
/* the browser-local catalogue, under the same tab as the server one. Read-vs-write
   is coloured because it is the only safety fact Chrome carries across registration;
   an unstated tool is deliberately neutral rather than green. */
.lx-wmcp-intro { padding:10px 9px; border:1px solid oklch(78% 0.06 300); background:linear-gradient(180deg,oklch(98% 0.02 300),oklch(95% 0.04 300)); color:oklch(32% 0.05 295); font-size:var(--text-xs); line-height:1.45; }
.lx-wmcp-intro b { color:oklch(35% 0.11 300); }
.lx-wmcp-intro code, .lx-wmcp-row code { font-family:var(--font-mono); font-size:var(--text-micro); }
.lx-wmcp-row { padding:7px 9px; border:1px solid oklch(88% 0.01 265); border-top:0; font-size:var(--text-xs); line-height:1.45; }
.lx-wmcp-row:first-of-type { border-top:1px solid oklch(88% 0.01 265); }
.lx-wmcp-read { color:oklch(48% 0.14 145); font-weight:bold; }
.lx-wmcp-write { color:oklch(52% 0.19 27); font-weight:bold; }
.lx-wmcp-k { color:oklch(52% 0.02 265); }
.lx-tools-fail { padding:6px 8px; border:1px solid oklch(62% 0.16 25); background:oklch(96% 0.03 25); color:oklch(38% 0.12 25); font-size:var(--text-xs); }
.lx-tools-fail ul { margin:3px 0 0; padding-left:17px; }
.lx-tools-list { border:1px solid var(--slate-80); }
.lx-tool + .lx-tool { border-top:1px solid oklch(88% 0.015 260); }
.lx-tool-head { box-sizing:border-box; display:flex; align-items:center; gap:6px; flex-wrap:wrap; width:100%; padding:5px 7px; border:0; background:var(--paper-cool); font:var(--text-sm) var(--font-mono); text-align:left; cursor:pointer; list-style:none; }
.lx-tool-head::-webkit-details-marker { display:none; }
@media (hover: hover) and (pointer: fine) {.lx-tool-head:hover { background:oklch(95% 0.02 262); }}
.lx-tool[open] > .lx-tool-head { background:oklch(93% 0.035 262); }
.lx-tool-name { font-weight:bold; color:oklch(30% 0.09 262); }
.lx-tool-body { padding:8px 9px 10px; background:oklch(99.5% 0.002 260); }
.lx-tool-desc { margin:0 0 6px; font-size:var(--text-xs); line-height:1.45; }
.lx-tool-frame, .lx-tool-curl { margin:0 0 6px; padding:7px 8px; background:oklch(24% 0.02 258); color:oklch(92% 0.03 150); font:var(--text-micro)/1.5 var(--font-mono); white-space:pre-wrap; word-break:break-word; overflow:auto; max-height:230px; }
.lx-tool-curl { color:oklch(90% 0.04 90); max-height:150px; }
.lx-tool-problems:empty { display:none; }
/* the generated controls */
.lx-tf { margin:0 0 10px; }
.lx-tf-head { display:flex; align-items:baseline; gap:6px; margin-bottom:2px; }
.lx-tf-label { display:flex; align-items:baseline; gap:6px; cursor:pointer; }
.lx-tf-name { font:bold var(--text-sm) var(--font-mono); color:oklch(28% 0.05 260); }
.lx-tf-req { font-size:var(--text-3xs); text-transform:uppercase; letter-spacing:0.04em; color:oklch(52% 0.19 25); }
.lx-tf-kind { margin-left:auto; font:var(--text-2xs) var(--font-mono); color:var(--slate-55); }
.lx-tf-desc { font-size:var(--text-micro); color:oklch(45% 0.02 260); margin-bottom:3px; line-height:1.4; }
.lx-tf-cons { font:var(--text-micro) var(--font-mono); color:oklch(42% 0.09 262); margin-bottom:3px; }
.lx-tf-warn { font-size:var(--text-micro); color:oklch(52% 0.13 75); margin-bottom:3px; }
.lx-tf-note { font-size:var(--text-micro); color:oklch(42% 0.02 260); background:var(--surface-desktop); border:1px solid oklch(85% 0.015 260); padding:4px 7px; margin-bottom:8px; }
.lx-tf-input { box-sizing:border-box; width:100%; font-family:var(--font-ui); font-size:var(--text-sm); color:oklch(18% 0.01 260); background:oklch(100% 0 0); padding:3px 5px; border-radius:0; border:1px solid oklch(66% 0.04 250); box-shadow:inset 1px 1px 0 oklch(0% 0 0/0.18), inset -1px -1px 0 oklch(100% 0 0); }
textarea.lx-tf-input { field-sizing:content; }
.lx-tf-input:focus { outline:none; border-color:var(--blue-50); box-shadow:inset 1px 1px 0 oklch(0% 0 0/0.18), 0 0 0 1px var(--blue-50); }
.lx-tf-json { font-family:var(--font-mono); font-size:var(--text-mono); }
.lx-tf-check { display:flex; align-items:center; gap:5px; font-size:var(--text-xs); }
.lx-tf-multi { background:oklch(100% 0 0); border:1px solid oklch(66% 0.04 250); box-shadow:inset 1px 1px 0 oklch(0% 0 0/0.18); padding:3px 6px; max-height:130px; overflow:auto; }
/* ── the NLWeb lens: one question, and how much of the answer is usable ────
   Reuses the Tools lens's intro card and opt-in button (.lx-tools-intro,
   .lx-browser-run) because it is the same affordance doing the same job: an
   explanation, then a button that costs somebody else a request. Hue shifts to
   green so the two panes are distinguishable at a glance without being a second
   design. */
.lx-nlweb-ask { display:flex; gap:6px; align-items:center; margin-top:8px; flex-wrap:wrap; }
.lx-nlweb-ask input { flex:1 1 200px; min-width:0; box-sizing:border-box; font-family:var(--font-ui); font-size:var(--text-sm); color:oklch(18% 0.01 260); background:oklch(100% 0 0); padding:3px 5px; border:1px solid oklch(66% 0.04 250); box-shadow:inset 1px 1px 0 oklch(0% 0 0/0.18), inset -1px -1px 0 oklch(100% 0 0); }
.lx-nlweb-ask input:focus { outline:none; border-color:var(--blue-50); box-shadow:inset 1px 1px 0 oklch(0% 0 0/0.18), 0 0 0 1px var(--blue-50); }
.lx-nlweb-ask .lx-browser-run { margin-top:0; }
.lx-nlweb-verdict { padding:6px 8px; margin-bottom:7px; border:1px solid oklch(80% 0.05 150); background:oklch(97% 0.02 150); color:oklch(34% 0.07 150); font-size:var(--text-xs); line-height:1.45; }
.lx-nlweb-shut { padding:6px 8px; border:1px solid var(--slate-80); background:var(--row-alt); color:oklch(40% 0.02 260); font-size:var(--text-xs); line-height:1.45; }
.lx-nlweb-cov { width:100%; border-collapse:collapse; font-size:var(--text-micro); margin-bottom:6px; }
.lx-nlweb-cov th { text-align:left; font-weight:normal; color:oklch(48% 0.02 250); border-bottom:1px solid oklch(85% 0.01 250); padding:2px 6px 3px; }
.lx-nlweb-cov td { padding:3px 6px; border-bottom:1px solid var(--mist-92); vertical-align:middle; }
.lx-nlweb-cov code { font:var(--text-micro) var(--font-mono); color:oklch(30% 0.07 262); }
.lx-nlweb-n { white-space:nowrap; font-variant-numeric:tabular-nums; }
.lx-nlweb-bar { width:88px; }
.lx-nlweb-bar i { display:block; height:8px; background:linear-gradient(180deg,oklch(78% 0.11 150),oklch(62% 0.14 152)); border:1px solid oklch(70% 0.06 150); }
/* The results can outgrow the pane, so they scroll inside their own box rather
   than widening the window. Site-wide rule. */
.lx-nlweb-results { max-height:360px; overflow:auto; border:1px solid oklch(84% 0.01 250); }
.lx-nlweb-results:empty { display:none; }
.lx-nlweb-row { padding:6px 8px; border-bottom:1px solid var(--mist-92); }
.lx-nlweb-row:last-child { border-bottom:0; }
.lx-nlweb-head { display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; }
.lx-nlweb-idx { font:var(--text-2xs) var(--font-mono); color:oklch(58% 0.02 250); }
.lx-nlweb-name { font-weight:bold; font-size:var(--text-xs); color:oklch(30% 0.07 262); }
.lx-nlweb-url { font:var(--text-2xs) var(--font-mono); color:oklch(45% 0.09 250); word-break:break-all; margin-top:1px; }
.lx-nlweb-desc { font-size:var(--text-micro); line-height:1.45; color:oklch(38% 0.015 260); margin-top:3px; }
.lx-nlweb-schema pre { margin:4px 0 0; padding:6px 7px; background:oklch(24% 0.02 258); color:oklch(92% 0.03 150); font:var(--text-2xs)/1.45 var(--font-mono); white-space:pre-wrap; word-break:break-word; overflow:auto; max-height:170px; }
.lx-nlweb-missing { margin-top:4px; padding:4px 7px; font-size:var(--text-micro); color:oklch(46% 0.11 45); background:oklch(97% 0.02 60); border:1px solid oklch(82% 0.06 60); }
.lx-md-run { margin-top:8px; }
.lx-md-note { padding:6px 8px; border:1px solid var(--slate-80); background:var(--row-alt); color:oklch(40% 0.02 260); font-size:var(--text-xs); line-height:1.45; }
.lx-md-verdict { padding:6px 8px; margin-bottom:7px; border:1px solid oklch(80% 0.05 150); background:oklch(97% 0.02 150); color:oklch(34% 0.07 150); font-size:var(--text-xs); line-height:1.45; }
.lx-md-agents { width:100%; border-collapse:collapse; font-size:var(--text-micro); margin-bottom:7px; table-layout:fixed; }
.lx-md-agents th { text-align:left; font-weight:normal; color:oklch(48% 0.02 250); border-bottom:1px solid oklch(85% 0.01 250); padding:2px 6px 3px; }
.lx-md-agents td { padding:4px 6px; border-bottom:1px solid var(--mist-92); vertical-align:top; }
.lx-md-agents td:first-child { width:23%; }
.lx-md-agents code { font:var(--text-2xs) var(--font-mono); color:oklch(30% 0.07 262); word-break:break-word; }
.lx-md-vendor { font-size:var(--text-2xs); color:oklch(55% 0.02 250); margin-top:2px; }
.lx-md-gets { width:22%; white-space:nowrap; }
/* The row tint is the table's whole point: which clients get Markdown has to be
   readable at a glance, before anybody parses a content-type. */
.lx-md-yes td { background:oklch(98% 0.02 150); }
.lx-md-no td  { background:oklch(98% 0.02 60); }
.lx-md-err td { background:var(--row-alt); color:oklch(52% 0.02 260); }
.lx-md-delta { padding:6px 8px; margin-bottom:7px; border:1px solid oklch(84% 0.04 250); background:oklch(97% 0.012 250); font-size:var(--text-xs); line-height:1.5; }
.lx-md-delta b { font-size:var(--text-lede); color:oklch(38% 0.13 262); }
.lx-md-checks { border:1px solid oklch(84% 0.01 250); }
.lx-md-check { display:flex; gap:7px; align-items:flex-start; padding:5px 8px; border-bottom:1px solid var(--mist-92); }
.lx-md-check:last-child { border-bottom:0; }
.lx-md-check code { font:var(--text-micro) var(--font-mono); color:oklch(30% 0.07 262); }
.lx-md-detail { font-size:var(--text-micro); line-height:1.45; color:oklch(38% 0.015 260); margin-top:2px; }
.lx-md-sample { margin:0; padding:6px 7px; background:oklch(24% 0.02 258); color:oklch(92% 0.03 150); font:var(--text-2xs)/1.45 var(--font-mono); white-space:pre-wrap; word-break:break-word; overflow:auto; max-height:220px; }
.lx-tf-multi-row { display:flex; align-items:center; gap:5px; padding:1px 0; font-size:var(--text-xs); }
.lx-tf-row { display:flex; gap:6px; align-items:flex-start; padding:6px; margin-bottom:5px; background:oklch(96% 0.006 260); border:1px solid oklch(84% 0.015 260); }
.lx-tf-row > *:first-child { flex:1; min-width:0; }
.lx-tf-row .lx-tf:last-child { margin-bottom:0; }
.lx-tf-group { padding:7px 8px; background:oklch(96% 0.006 260); border:1px solid oklch(84% 0.015 260); }
.lx-tf-group .lx-tf:last-child { margin-bottom:0; }
.lx-tf-const { font:var(--text-mono) var(--font-mono); color:oklch(45% 0.02 260); }
.lx-tf-add, .lx-tf-kill, .lx-tool-copy { font:var(--text-2xs) var(--font-ui); padding:2px 9px; cursor:pointer; border:1px solid oklch(64% 0.03 255); border-radius:3px; background:linear-gradient(180deg,oklch(100% 0 0),var(--mist-92)); color:oklch(20% 0.01 260); }
@media (hover: hover) and (pointer: fine) {.lx-tf-add:hover, .lx-tf-kill:hover, .lx-tool-copy:hover { border-color:oklch(70% 0.13 65); }}
.lx-tf-kill { flex:none; min-width:22px; padding:1px 6px; }
.lx-wire-split { margin:6px 0 8px; }
.lx-wire-bar { display:flex; height:18px; border:1px solid oklch(62% 0.02 250); background:var(--grey-94); overflow:hidden; }
.lx-wire-bar span { display:block; height:100%; }
.lx-wire-bar .lx-wire-first, .lx-wire-legend i.lx-wire-first { background:linear-gradient(180deg,oklch(74% 0.12 240),oklch(58% 0.15 245)); }
.lx-wire-bar .lx-wire-third, .lx-wire-legend i.lx-wire-third { background:linear-gradient(180deg,oklch(74% 0.14 35),oklch(58% 0.17 30)); }
.lx-wire-legend { display:flex; flex-wrap:wrap; gap:4px 14px; margin-top:5px; font-size:var(--text-2xs); color:oklch(42% 0.02 250); }
.lx-wire-legend span { display:flex; align-items:center; gap:5px; }
.lx-wire-legend i { display:inline-block; width:10px; height:10px; border:1px solid oklch(55% 0.02 250); }
.lx-wire-types { list-style:none; margin:4px 0 2px; padding:0; display:grid; gap:3px; }
.lx-wire-types li { display:grid; grid-template-columns:minmax(96px,.6fr) 1fr minmax(96px,auto); align-items:center; gap:8px; font-size:var(--text-micro); }
.lx-wire-types b { color:oklch(35% 0.05 255); font-weight:normal; }
.lx-wire-track { display:block; height:9px; background:oklch(93% 0 0); border:1px solid oklch(80% 0.01 250); }
.lx-wire-track i { display:block; height:100%; background:linear-gradient(180deg,oklch(76% 0.1 240),oklch(60% 0.13 245)); }
.lx-wire-n { text-align:right; color:oklch(45% 0.02 250); font-variant-numeric:tabular-nums; }
.lx-wire-dot { display:inline-block; width:7px; height:7px; margin-right:5px; border-radius:50%; vertical-align:middle; }
.lx-wire-dot.third { background:oklch(62% 0.17 30); }
.lx-wire-dot.first { background:oklch(64% 0.14 245); }
.lx-wire-hosts td, .lx-wire-list td { font-variant-numeric:tabular-nums; }
.lx-wire-hosts code, .lx-wire-list code { font:var(--text-2xs) var(--font-mono); }
/* The row list is the one place here that can outgrow the pane, so it scrolls
   inside its own box rather than widening the window (the site-wide rule). */
.lx-wire-scroll { max-height:320px; overflow:auto; border:1px solid oklch(84% 0.01 250); }
.lx-wire-list { width:100%; }
.lx-wire-list thead th { position:sticky; top:0; background:var(--surface-desktop); font-size:var(--text-2xs); text-align:left; }
.lx-wire-row.is-third td:first-child { border-left:3px solid oklch(70% 0.15 30); }
.lx-wire-row.is-failed { background:oklch(96% 0.04 25); }

/* rendered machine content */
.lx-h-title { font-family:var(--font-caption); font-size:var(--text-lg); font-weight:bold; color:oklch(30% 0.06 255); margin:0 0 8px; }
.lx-h-text { font-size:var(--text-ui); line-height:1.55; color:var(--grey-28); white-space:pre-wrap; }
.lx-h-outline { margin:0 0 12px; padding:8px 10px; background:oklch(98% 0.01 250); border:1px solid oklch(90% 0.02 250); border-radius:3px; font-size:var(--text-xs); }
.lx-h-outline a { color:var(--link); text-decoration:none; }
.lx-pre { font-family:var(--font-mono); font-size:var(--text-micro); line-height:1.45; white-space:pre-wrap; word-break:break-word; background:oklch(20% 0.02 255); color:oklch(92% 0.02 150); padding:9px 10px; border-radius:3px; overflow:auto; max-height:520px; }
.lx-pre-light { background:oklch(98.5% 0.008 250); color:oklch(25% 0.02 255); border:1px solid oklch(90% 0.02 250); }
.lx-sec { margin:0 0 15px; }
.lx-sec-h { font-family:var(--font-caption); font-size:var(--text-ui); font-weight:bold; color:oklch(33% 0.09 263); margin:0 0 2px; display:flex; align-items:center; gap:7px; }
.lx-badge { font-family:var(--font-mono); font-size:var(--text-3xs); font-weight:normal; color:#fff; background:oklch(52% 0.13 255); border-radius:8px; padding:1px 7px; }
.lx-badge.warn { background:oklch(60% 0.16 50); }
.lx-badge.ok { background:oklch(52% 0.13 150); }
.lx-badge.off { background:var(--grey-60); }
.lx-cap { font-size:var(--text-micro); color:var(--ink-dim); margin:0 0 6px; font-style:italic; }
.lx-kv { width:100%; border-collapse:collapse; font-size:var(--text-xs); }
.lx-kv td { border-bottom:1px solid var(--surface-desktop); padding:3px 6px 3px 0; vertical-align:top; }
.lx-kv td:first-child { font-family:var(--font-mono); color:oklch(42% 0.08 255); white-space:nowrap; width:1%; padding-right:12px; }
.lx-kv td:last-child { color:var(--grey-28); word-break:break-word; }
.lx-tags { display:flex; flex-wrap:wrap; gap:4px; margin:4px 0 0; }
.lx-tag { font-family:var(--font-mono); font-size:var(--text-2xs); color:oklch(33% 0.06 255); background:oklch(95% 0.02 255); border:1px solid oklch(80% 0.03 255); border-radius:3px; padding:1px 6px; }
.lx-none { font-size:var(--text-xs); color:var(--ink-faint); padding:2px 0; }
.lx-ogcard { display:flex; gap:9px; border:1px solid var(--slate-85); border-radius:4px; padding:8px; background:oklch(99% 0.004 250); }
.lx-ogcard img { width:96px; height:96px; object-fit:cover; border-radius:3px; flex:0 0 auto; background:oklch(92% 0 0); }
.lx-ogcard .t { font-weight:bold; font-size:var(--text-sm); color:oklch(28% 0.04 255); }
.lx-ogcard .d { font-size:var(--text-xs); color:var(--ink-quiet); margin-top:3px; }
.lx-ogcard .u { font-family:var(--font-mono); font-size:var(--text-2xs); color:oklch(50% 0.05 150); margin-top:4px; }

/* Terms lens: the open → signaled → enforced → paid spectrum + bot scoreboard */
.lx-spectrum { display:flex; border:1px solid oklch(70% 0.03 250); border-radius:3px; overflow:hidden; margin:2px 0 8px; }
.lx-spec { flex:1 1 0; text-align:center; padding:5px 4px 6px; background:var(--row-alt); border-right:1px solid oklch(88% 0.01 250); }
.lx-spec:last-child { border-right:none; }
.lx-spec b { display:block; font-size:var(--text-xs); color:oklch(40% 0.02 255); }
.lx-spec span { font-size:var(--text-2xs); color:oklch(55% 0 0); }
.lx-spec.is-here { background:linear-gradient(180deg, oklch(58% 0.15 255), oklch(44% 0.18 257)); }
.lx-spec.is-here b, .lx-spec.is-here span { color:#fff; }
.lx-why { margin:0 0 4px; padding-left:18px; font-size:var(--text-xs); color:var(--grey-35); }
.lx-why li { margin:1px 0; }
.lx-bots { width:100%; border-collapse:collapse; font-size:var(--text-xs); }
.lx-bots td, .lx-bots th { border-bottom:1px solid var(--surface-desktop); padding:3px 8px 3px 0; text-align:left; vertical-align:top; }
.lx-bots th { font-size:var(--text-2xs); font-weight:normal; color:var(--ink-dim); text-transform:uppercase; letter-spacing:.05em; }
.lx-bots .ua { font-family:var(--font-mono); color:oklch(30% 0.05 255); white-space:nowrap; }
.lx-bots .rule { font-family:var(--font-mono); font-size:var(--text-2xs); color:var(--grey-48); word-break:break-all; }
.lx-bots .who { color:oklch(55% 0 0); font-size:var(--text-2xs); }
.lx-readiness-hero { display:flex; align-items:center; gap:15px; padding:10px 12px; margin:0 0 9px; border:1px solid oklch(73% 0.06 250); border-radius:4px; background:linear-gradient(105deg,oklch(97% 0.025 250),#fff); }
.lx-readiness-number { font:bold 29pt var(--font-caption); line-height:1; color:oklch(38% 0.14 255); white-space:nowrap; }
.lx-readiness-number span { font:normal var(--text-ui) var(--font-ui); color:oklch(53% 0 0); margin-left:2px; }
.lx-readiness-kicker { font:var(--text-2xs) var(--font-ui); color:var(--ink-dim); text-transform:uppercase; letter-spacing:.06em; }
.lx-readiness-level { display:flex; align-items:center; gap:6px; margin:2px 0 3px; font-size:var(--text-ui); color:oklch(30% 0.04 255); }
.lx-composite-hero { border-color:oklch(65% 0.12 255); background:linear-gradient(105deg,oklch(95% 0.045 255),#fff 70%); }
.lx-composite-sources { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; margin:0 0 7px; }
.lx-composite-source { min-width:0; padding:7px 8px; border:1px solid oklch(82% 0.035 250); border-top:3px solid oklch(55% 0.13 255); border-radius:3px; background:#fff; }
.lx-composite-source.is-waiting { border-top-color:oklch(68% 0.14 85); background:oklch(98% 0.02 85); }
.lx-composite-source.is-missing { border-top-color:var(--grey-60); background:oklch(97% 0 0); }
.lx-composite-source-top { display:grid; grid-template-columns:auto 1fr auto; align-items:baseline; gap:5px; }
.lx-composite-source-top > span { font:var(--text-3xs) var(--font-mono); color:oklch(58% 0.08 255); }
.lx-composite-source-top b { font-size:var(--text-micro); color:oklch(32% 0.06 255); }
.lx-composite-source-top strong { font:bold var(--text-lg) var(--font-mono); color:oklch(40% 0.13 150); white-space:nowrap; }
.lx-composite-source-top strong span { font:var(--text-3xs) var(--font-ui); color:oklch(55% 0 0); }
.lx-composite-caption { min-height:34px; margin:5px 0; color:var(--grey-48); font-size:var(--text-2xs); line-height:1.35; }
.lx-composite-caption a { color:oklch(40% 0.14 255); }
.lx-composite-source ul { list-style:none; margin:5px 0 0; padding:5px 0 0; border-top:1px dotted oklch(84% 0.02 250); font-size:var(--text-3xs); color:oklch(45% 0.03 255); }
.lx-composite-source li { margin:2px 0; }
.lx-composite-formula { display:flex; justify-content:center; align-items:baseline; gap:6px; margin:0 0 12px; padding:6px 8px; border:1px solid oklch(82% 0.04 255); background:oklch(97% 0.02 255); font:var(--text-mono) var(--font-mono); color:oklch(44% 0.05 255); }
.lx-composite-formula b { color:oklch(35% 0.11 255); }
.lx-composite-formula span { color:oklch(53% 0 0); }
.lx-composite-formula strong { margin-left:5px; color:oklch(36% 0.14 150); font-size:var(--text-lede); }
.lx-local-mirror { display:flex; align-items:center; gap:7px; margin:4px 0 7px; color:oklch(35% 0.05 255); }
.lx-local-mirror > b { font:bold 17pt var(--font-mono); color:oklch(39% 0.13 255); }
.lx-readiness-cats { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:5px; margin:5px 0 12px; }
.lx-readiness-cat { border:1px solid oklch(82% 0.03 250); border-radius:3px; padding:6px 8px; background:#fff; }
.lx-readiness-cat > div { display:flex; justify-content:space-between; gap:7px; font-size:var(--text-micro); color:oklch(37% 0.04 255); }
.lx-readiness-cat > div span { font:var(--text-2xs) var(--font-mono); color:oklch(55% 0 0); white-space:nowrap; }
.lx-readiness-cat strong { display:block; margin-top:2px; font:bold var(--text-h1) var(--font-mono); color:oklch(43% 0.13 150); }
.lx-readiness-cat.is-skipped strong { color:var(--ink-faint); }
.lx-projection { margin:0 0 12px; padding:6px 8px; border-left:3px solid oklch(60% 0.15 50); background:oklch(97% 0.035 75); color:oklch(42% 0.06 50); font-size:var(--text-micro); }
.lx-projection span { color:var(--ink-dim); }
.lx-readiness-checks { display:grid; gap:5px; margin-top:7px; }
.lx-readiness-check { padding:6px 8px; border:1px solid oklch(88% 0.015 250); border-radius:3px; background:#fff; }
.lx-readiness-check-top { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.lx-readiness-check-top b { font-size:var(--text-xs); color:oklch(32% 0.05 255); }
.lx-readiness-detail { margin-top:2px; font-size:var(--text-micro); color:var(--ink-dim); }
.lx-readiness-consume { margin-top:3px; font-size:var(--text-2xs); color:oklch(46% 0.06 255); border-left:2px solid oklch(78% 0.06 255); padding-left:6px; }
.lx-readiness-fix { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:5px; padding-top:5px; border-top:1px dotted var(--slate-85); font-size:var(--text-micro); color:oklch(42% 0.07 50); }
/* 19 -> 24px tall, and it costs NOTHING: every .lx-readiness-fix row is already
   40-56px because the fix text wraps, so the row was never sized by this button.
   Measured on the live page: all 14 row heights are identical before and after.
   Also lands them on the same 23-24px as .lx-go, .lx-seg and .lx-chip. */
.lx-copy-fix, .lx-copy-all { box-sizing:border-box; min-height:24px; border:1px solid oklch(62% 0.05 250); border-radius:3px; padding:2px 7px; background:linear-gradient(180deg,#fff,oklch(91% 0.012 250)); color:oklch(34% 0.07 255); font:var(--text-2xs) var(--font-ui); cursor:pointer; white-space:nowrap; }
@media (hover: hover) and (pointer: fine) {.lx-copy-fix:hover, .lx-copy-all:hover { background:oklch(93% 0.04 250); }}
.lx-copy-all { margin:0 0 7px; font-weight:bold; }
.lx-next-actions { display:grid; gap:4px; margin:0 0 9px; }
.lx-next-actions div { display:grid; grid-template-columns:145px 1fr; gap:8px; padding:4px 6px; background:oklch(98% 0.01 250); border-left:3px solid oklch(60% 0.15 50); font-size:var(--text-micro); }
.lx-next-actions b { color:oklch(34% 0.07 255); }
.lx-next-actions span { color:var(--ink-quiet); }
.lx-need-skip div { grid-template-columns:1fr; gap:1px; border-left-color:var(--grey-60); }
.lx-readiness-cat strong span { font:var(--text-2xs) var(--font-mono); color:var(--ink-faint); }
.lx-bot-matrix { width:100%; border-collapse:collapse; font-size:var(--text-micro); }
.lx-bot-matrix td, .lx-bot-matrix th { border-bottom:1px solid var(--surface-desktop); padding:4px 7px 4px 0; text-align:left; vertical-align:top; }
.lx-bot-matrix th { font-size:var(--text-3xs); font-weight:normal; color:var(--ink-dim); text-transform:uppercase; letter-spacing:.04em; }
.lx-bot-matrix .ua { font-family:var(--font-mono); color:oklch(30% 0.05 255); white-space:nowrap; }
.lx-bot-matrix .rule { color:var(--grey-48); }
.lx-bot-matrix tr.control td { background:oklch(97.5% 0.012 250); }
.lx-bot-matrix tr.control .ua b { color:oklch(42% 0.03 250); }
.lx-bot-matrix .tag { display:inline-block; margin-left:5px; padding:0 4px; border-radius:2px; font-family:var(--font-ui); font-size:var(--text-4xs); text-transform:uppercase; letter-spacing:.05em; color:oklch(38% 0.04 250); background:oklch(90% 0.03 250); vertical-align:1px; }
.lx-bot-matrix .na { color:var(--ink-faint); }
.lx-bot-caveat { margin:0 0 8px; padding:6px 8px; border-left:3px solid oklch(72% 0.15 75); background:var(--amber-96); font-size:var(--text-micro); color:oklch(35% 0.04 60); }
.lx-badge.no { background:oklch(52% 0.17 27); }
.lx-kindrow td { font-family:var(--font-caption); font-size:var(--text-micro); font-weight:bold; color:oklch(38% 0.07 255); padding-top:9px; }
.lx-mult { font-family:var(--font-mono); font-size:var(--text-2xs); color:oklch(38% 0.09 150); background:oklch(94% 0.04 150); border:1px solid oklch(80% 0.06 150); border-radius:8px; padding:1px 7px; white-space:nowrap; }
.lx-bots th.num, .lx-bots td.num { text-align:right; font-family:var(--font-mono); white-space:nowrap; padding-right:10px; }

/* the dollar-thesis verdict strip, above every scanned lens. This is the one
   claim on the page a non-technical reader repeats afterward, so it is the one
   block sized to be read across a room rather than over a shoulder: 10.6pt
   against the 9.4pt it replaces, which is the largest body text in the pane
   without competing with the readiness score's 29pt hero below it. Deliberately
   NOT a second hero number — two 30pt figures stacked would make neither read. */
.lx-verdict { margin:0 0 11px; padding:9px 12px; border:1px solid oklch(74% 0.09 150); border-left:4px solid oklch(52% 0.14 150); border-radius:3px; background:linear-gradient(180deg,oklch(98% 0.02 150),oklch(96% 0.03 150)); color:oklch(30% 0.03 255); font-size:var(--text-body); line-height:1.5; text-wrap:pretty; }
.lx-verdict b { color:oklch(34% 0.13 150); font-family:var(--font-mono); font-size:var(--text-ui); }
/* the readiness score, relocated from the pane body onto the strip: the pane
   below now shows the raw observation, and analysis rides up here with the
   dollars. One anchor number, not a second hero. */
/* a <button> now: the strip says "every check sits under Agent-ready?", so the
   number itself jumps there. Button chrome stripped; hover underlines the /100
   as the affordance. */
.lx-verdict-score { float:left; margin:1px 11px 2px 0; padding:0; border:0; background:none; cursor:pointer; font:bold 21pt var(--font-caption); line-height:1; color:oklch(38% 0.14 255); white-space:nowrap; }
.lx-verdict-score span { font:normal var(--text-xs) var(--font-ui); color:oklch(53% 0 0); }
@media (hover: hover) and (pointer: fine) {.lx-verdict-score:hover span { text-decoration:underline; color:var(--link); }}
.lx-verdict-score:focus-visible { outline:1px dotted var(--link); outline-offset:2px; }
.lx-verdict::after { content:""; display:block; clear:both; }

/* the computed HTTP-vs-rendered disagreement, atop the Browser Run pane */
.lx-browser-delta { margin:0 0 10px; padding:8px 11px; border:1px solid oklch(74% 0.08 210); border-left:4px solid oklch(50% 0.12 215); border-radius:3px; background:linear-gradient(180deg,oklch(98% 0.015 210),oklch(95% 0.025 210)); color:oklch(29% 0.04 220); font-size:var(--text-sm); line-height:1.5; text-wrap:pretty; }
.lx-browser-delta b { color:oklch(32% 0.11 220); font-family:var(--font-mono); }

/* agent trace: an XP console of what an agent would do */
.lx-trace { font-family:var(--font-mono); font-size:var(--text-micro); line-height:1.5; background:oklch(22% 0.02 255); border-radius:3px; padding:9px 10px; color:oklch(90% 0.02 150); }
.lx-trace-line { display:grid; grid-template-columns:14px 1fr; gap:6px; padding:2px 0; align-items:start; }
.lx-trace-line + .lx-trace-line { border-top:1px solid var(--slate-30); }
.lx-trace-g { text-align:center; font-weight:bold; }
.lx-trace-line.ok .lx-trace-g { color:oklch(78% 0.16 150); }
.lx-trace-line.warn .lx-trace-g { color:oklch(80% 0.15 85); }
.lx-trace-line.no .lx-trace-g { color:oklch(72% 0.17 27); }

/* Machine briefing + Delta lab */
.lx-mode-note { margin:7px 0 0; padding:5px 8px; border-left:3px solid oklch(55% 0.14 250); background:oklch(97% 0.012 250); color:oklch(42% 0.03 255); font-size:var(--text-micro); }
.lx-brief-lede { margin:0 0 10px; padding:7px 9px; border:1px solid oklch(82% 0.04 250); background:linear-gradient(180deg,oklch(98% 0.01 250),var(--slate-94)); color:oklch(31% 0.04 255); font-size:var(--text-xs); line-height:1.45; }
.lx-brief-lede b { color:oklch(35% 0.13 250); }
.lx-focus { margin:0 0 12px; padding:7px 8px 1px; border:1px solid oklch(77% 0.07 250); background:linear-gradient(180deg,oklch(98% 0.018 250),var(--slate-94)); box-shadow:inset 0 1px #fff; }
.lx-focus .lx-sec { margin-bottom:7px; }
.lx-focus .lx-sec-h { color:oklch(29% 0.12 250); }
.lx-focus .lx-kv td { border-bottom-color:oklch(88% 0.025 250); }
.lx-delta-intro { margin:0 0 10px; padding:7px 9px; border:1px solid oklch(82% 0.08 75); background:oklch(97% 0.035 85); color:oklch(39% 0.05 60); font-size:var(--text-xs); line-height:1.45; }
.lx-cf-credit { margin-top:10px; font-size:var(--text-2xs); color:oklch(55% 0 0); line-height:1.5; }
.lx-cf-credit a { color:var(--link); }
/* auto-fill, not a fixed 2: Delta owns the full 980px window now that the
   Human pane no longer rides along, so the cards flow 3-up there and still
   collapse cleanly wherever the grid lands somewhere narrower. */
.lx-cf-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(270px,1fr)); gap:6px; margin:5px 0 12px; }
.lx-cf-card { border:1px solid oklch(82% 0.03 250); border-radius:3px; padding:7px 8px; background:oklch(99% 0.003 250); }
.lx-cf-card:has(.lx-cf-toggle[aria-pressed="true"]) { border-color:oklch(61% 0.13 150); background:oklch(97% 0.025 150); }
.lx-cf-card h4 { margin:0 0 3px; font-family:var(--font-caption); font-size:var(--text-xs); color:oklch(32% 0.07 255); }
.lx-cf-card p { margin:0 0 6px; color:var(--grey-48); font-size:var(--text-micro); line-height:1.35; }
.lx-cf-toggle { display:inline-flex; align-items:center; gap:5px; border:1px solid oklch(65% 0.03 250); border-radius:3px; padding:2px 6px; background:linear-gradient(180deg,#fff,oklch(91% 0.012 250)); color:oklch(34% 0.06 255); font-family:var(--font-mono); font-size:var(--text-2xs); cursor:pointer; }
@media (hover: hover) and (pointer: fine) {.lx-cf-toggle:hover { border-color:oklch(48% 0.12 250); }}
.lx-cf-toggle[aria-pressed="true"] { color:#fff; border-color:oklch(43% 0.12 150); background:linear-gradient(180deg,oklch(59% 0.13 150),oklch(45% 0.15 150)); }
.lx-cf-dot { width:7px; height:7px; display:inline-block; border-radius:50%; background:var(--grey-60); }
.lx-cf-toggle[aria-pressed="true"] .lx-cf-dot { background:oklch(88% 0.15 105); }
.lx-path { display:grid; gap:5px; margin-top:4px; }
.lx-stage { display:grid; grid-template-columns:88px 1fr; gap:7px; align-items:start; padding:5px 0; border-bottom:1px solid var(--surface-desktop); font-size:var(--text-micro); }
.lx-stage:last-child { border-bottom:0; }
.lx-stage-name { font-family:var(--font-mono); color:oklch(39% 0.08 255); }
.lx-stage-copy { color:var(--grey-35); }
.lx-stage-copy .lx-badge { margin-right:4px; }
.lx-proof { margin-top:8px; font-size:var(--text-2xs); color:var(--ink-dim); }
.lx-proof b { color:oklch(38% 0.06 255); }
@media (max-width:700px){ .lx-composite-sources{ grid-template-columns:1fr; } .lx-composite-caption{ min-height:0; } }
@media (max-width:560px){ .lx-cf-grid{ grid-template-columns:1fr; } .lx-stage{ grid-template-columns:74px 1fr; } .lx-readiness-cats{ grid-template-columns:1fr; } .lx-readiness-hero{ align-items:flex-start; } .lx-next-actions div{ grid-template-columns:1fr; gap:2px; } .lx-bot-matrix{ min-width:620px; } .lx-reader-recovery li{ grid-template-columns:1fr; gap:2px; } }

/* state of the machine web — a compact rail on the page, full sourced cards in
   a dialog the rail's "?" opens (it used to open itself on arrival) */
/* the rail is one line of headline numbers between the lede and the address bar,
   sunken like an XP status strip so it reads as instrumentation, not another
   paragraph. The "?" is pinned to the strip's top-right, so it stays put when
   the facts stack under 560px. */
.lx-sow-rail { display:flex; align-items:flex-start; gap:8px; margin:0 0 9px; padding:4px 6px 4px 8px; font-size:var(--text-micro); color:oklch(45% 0.02 255); background:var(--row-alt); border:1px solid; border-color:var(--slate-80) oklch(97% 0 0) oklch(97% 0 0) var(--slate-80); border-radius:2px; }
.lx-sow-facts { display:flex; align-items:center; flex-wrap:wrap; gap:2px 10px; flex:1 1 auto; min-width:0; }
.lx-sow-rail-k { color:var(--ink-dim); }
.lx-sow-i { white-space:nowrap; }
.lx-sow-i b { font-family:var(--font-mono); font-size:var(--text-mono); color:oklch(40% 0.14 255); }
/* the one control here that does NOT grow: a 24px "?" turns this status strip
   into a toolbar (measured: the rail goes 29px -> 34px). So the face stays
   19x19 and only the TARGET grows, via a transparent ::after. -3.5px, not -3:
   an abs-positioned child insets from the PADDING box, which is 17px once the
   1px borders come off, so 17 + 3.5 + 3.5 = exactly 24. The 8px gap to
   .lx-sow-facts is text rather than a target, so nothing can collide. */
.lx-sow-q { position:relative; flex:0 0 auto; min-width:0; width:19px; height:19px; padding:0; font-weight:bold; font-size:var(--text-xs); line-height:17px; color:oklch(35% 0.10 258); }
.lx-sow-q::after { content:''; position:absolute; inset:-3.5px; }
.lx-sow-q:active { padding:0 0 0 1px; }
@media (max-width:560px){ .lx-sow-i-x { display:none; } }
/* the shadow is luna.css's modal idiom verbatim (#axp-run): a hard 4px offset
   with NO blur, plus one tight ambient. XP dialogs really did drop a shadow,
   but it was cast, not diffused — the single 0 10px 40px this replaced read as
   a 2015 elevation surface. */
.lx-sow-dialog { padding:0; margin:auto; width:min(660px,calc(100vw - 26px)); max-height:min(88vh,700px); color:oklch(28% 0.02 255); background:var(--surface-desktop); border:1px solid oklch(44% 0.09 258); border-radius:6px 6px 3px 3px; box-shadow:4px 4px 0 oklch(from var(--luna-34) l c h / .35),2px 3px 12px -2px oklch(30% 0.12 263 / .55); overflow:hidden; display:none; flex-direction:column; }
.lx-sow-dialog[open] { display:flex; }
.lx-sow-dialog::backdrop { background:oklch(22% 0.04 258 / .38); }
/* open and close on a short scale-from-the-button, so the panel arrives and
   leaves instead of blinking. display + overlay have to ride along as discrete
   transitions or the exit frame never paints; @starting-style supplies the
   entry frame. The closed display:none is also the hit-testing contract: an
   authored display:flex overrides the browser's dialog:not([open]) rule and
   leaves an invisible window swallowing clicks after close. Reduced motion and
   browsers without discrete transitions get the safe instant swap. */
@media (prefers-reduced-motion:no-preference){
  .lx-sow-dialog { opacity:0; transform:scale(.96); transition:opacity var(--xp-transition-fade), transform var(--xp-transition-fade), overlay var(--xp-transition-fade) allow-discrete, display var(--xp-transition-fade) allow-discrete; }
  .lx-sow-dialog[open] { opacity:1; transform:scale(1); }
  @starting-style { .lx-sow-dialog[open] { opacity:0; transform:scale(.96); } }
  .lx-sow-dialog::backdrop { opacity:0; transition:opacity var(--xp-transition-fade), overlay var(--xp-transition-fade) allow-discrete, display var(--xp-transition-fade) allow-discrete; }
  .lx-sow-dialog[open]::backdrop { opacity:1; }
  @starting-style { .lx-sow-dialog[open]::backdrop { opacity:0; } }
}
.lx-sow-tb { display:flex; align-items:center; gap:8px; flex:0 0 auto; padding:3px 4px 4px 10px; background:linear-gradient(180deg, oklch(62% 0.16 256), oklch(45% 0.19 260)); }
.lx-sow-kicker { font:bold var(--text-body) var(--font-caption); color:#fff; text-shadow:0 1px 1px oklch(24% 0.1 260 / .6); }
/* 24x24 rather than the ::after trick the other two use, because both pseudos
   here already draw the X. XP's own caption close was 21px tall, so this is
   nearer the real thing than the 20 it replaces; .lx-sow-tb sheds 2px of
   padding so the caption bar grows 2px rather than 4. */
.lx-sow-x { margin-left:auto; width:24px; height:24px; padding:0; overflow:hidden; font-size:0; cursor:pointer; position:relative; border:1px solid var(--red-59); border-radius:3px; background-color:var(--red-65); background-image:linear-gradient(180deg,var(--red-70),var(--red-65) 55%,var(--red-50)); }
.lx-sow-x:focus-visible { filter:brightness(1.12); outline:none; box-shadow:0 0 4px oklch(70% 0.18 30 / .7); }
@media (hover: hover) and (pointer: fine) {.lx-sow-x:hover { filter:brightness(1.12); outline:none; box-shadow:0 0 4px oklch(70% 0.18 30 / .7); }}
.lx-sow-x::before, .lx-sow-x::after { content:''; position:absolute; left:50%; top:50%; width:11px; height:2px; margin:-1px 0 0 -5.5px; background:#fff; }
.lx-sow-x::before { transform:rotate(45deg); } .lx-sow-x::after { transform:rotate(-45deg); }
.lx-sow-inner { padding:11px 13px 13px; overflow:auto; }
.lx-sow-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
.lx-sow-card { border:1px solid oklch(86% 0.02 250); border-radius:3px; background:#fff; padding:8px 10px; }
.lx-sow-stat { font:bold var(--text-h2) var(--font-mono); color:oklch(40% 0.14 255); margin:0 0 3px; line-height:1.1; }
.lx-sow-claim { font-size:var(--text-micro); line-height:1.42; color:var(--slate-30); }
.lx-sow-src { margin-top:4px; font-size:var(--text-2xs); color:oklch(55% 0 0); }
.lx-sow-src a { color:var(--link); text-decoration:none; }
.lx-sow-foot { margin-top:10px; padding-top:8px; border-top:1px solid var(--slate-88); font-size:var(--text-xs); line-height:1.45; color:oklch(38% 0.02 255); }
.lx-sow-foot b { color:oklch(33% 0.10 263); }
.lx-sow-open { font:inherit; color:var(--link); background:none; border:none; padding:0; cursor:pointer; text-decoration:underline; }
@media (max-width:520px){ .lx-sow-grid{ grid-template-columns:1fr; } }

/* the About dialog: three eras + the instrument's rules. Shares the sow dialog
   chrome; only the inner layout is its own. */
.lx-abt-thesis { margin:0 0 11px; font-size:var(--text-sm); line-height:1.5; color:oklch(28% 0.02 255); }
.lx-abt-era { display:grid; grid-template-columns:82px 1fr; gap:10px; padding:9px 0; border-top:1px solid var(--slate-88); }
.lx-abt-when b { display:block; font-family:var(--font-caption); font-size:var(--text-ui); color:oklch(33% 0.10 263); }
.lx-abt-when span { font-family:var(--font-mono); font-size:var(--text-2xs); color:oklch(55% 0 0); }
.lx-abt-label { font-weight:bold; font-size:var(--text-xs); color:oklch(30% 0.05 255); margin:0 0 2px; }
.lx-abt-claim { font-size:var(--text-xs); line-height:1.45; color:oklch(33% 0.01 255); }
.lx-abt-jumps { margin-top:6px; display:flex; align-items:center; flex-wrap:wrap; gap:5px; }
.lx-abt-jumps > span { font-size:var(--text-2xs); color:var(--ink-dim); }
.lx-abt-rules { margin-top:4px; padding:8px 10px; border:1px solid oklch(86% 0.02 250); border-radius:3px; background:#fff; }
.lx-abt-rules > b { display:block; font-family:var(--font-caption); font-size:var(--text-xs); color:oklch(33% 0.10 263); margin:0 0 4px; }
@media (max-width:520px){ .lx-abt-era { grid-template-columns:1fr; gap:3px; } }

/* head-to-head (?url=A&vs=B): two sites, one rubric. .lx-off hides the
   single-scan chrome while the DOM stays intact, so leaving vs mode is a class
   flip rather than a rebuild. !important because the toolbar/panes carry their
   own display values that would otherwise beat the [class] toggle. */
.lx-off { display:none !important; }
.lx-addr-vs { margin-top:4px; }
.lx-vs-toggle { font-weight:normal; padding:3px 10px; }
.lx-vs-note { margin:7px 0 0; padding:5px 8px; border-left:3px solid oklch(55% 0.14 250); background:oklch(97% 0.012 250); color:oklch(42% 0.03 255); font-size:var(--text-micro); }
.lx-vs-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin-top:8px; }
.lx-vs-col { border:1px solid oklch(70% 0.03 250); border-radius:3px; background:#fff; padding:0 0 9px; }
.lx-vs-h { font-family:var(--font-caption); font-size:var(--text-micro); font-weight:bold; text-transform:uppercase; letter-spacing:.05em; color:#fff; background:linear-gradient(180deg, oklch(56% 0.12 252), oklch(45% 0.15 255)); padding:4px 8px; border-radius:2px 2px 0 0; display:flex; justify-content:space-between; align-items:center; gap:8px; }
.lx-vs-h span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lx-vs-h a { color:#fff; font-weight:normal; text-transform:none; letter-spacing:0; font-size:var(--text-2xs); white-space:nowrap; }
.lx-vs-body { padding:8px 10px 0; }
.lx-vs-score { display:flex; align-items:center; gap:8px; margin:2px 0 9px; }
.lx-vs-score b { font:bold 26pt var(--font-caption); line-height:1; color:oklch(38% 0.14 255); white-space:nowrap; }
.lx-vs-score b span { font:normal var(--text-sm) var(--font-ui); color:oklch(53% 0 0); }
.lx-vs-score > span:last-child { font-size:var(--text-xs); color:oklch(30% 0.04 255); }
.lx-vs-headline { margin-top:8px; padding:9px 12px; border:1px solid oklch(74% 0.09 150); border-left:4px solid oklch(52% 0.14 150); border-radius:3px; background:linear-gradient(180deg,oklch(98% 0.02 150),oklch(96% 0.03 150)); color:oklch(30% 0.03 255); font-size:var(--text-body); line-height:1.5; text-wrap:pretty; }
.lx-vs-headline b { color:oklch(34% 0.13 150); font-family:var(--font-mono); font-size:var(--text-ui); }
@media (max-width:640px){ .lx-vs-grid{ grid-template-columns:1fr; } }

/* status bar */
.lx-status { margin-top:9px; border-top:1px solid var(--rule); padding-top:6px; display:flex; flex-wrap:wrap; gap:5px 14px; font-size:var(--text-micro); color:var(--ink-quiet); }
.lx-status b { color:oklch(30% 0.04 255); font-weight:bold; }
.lx-status .err { color:oklch(55% 0.2 27); font-weight:bold; }
footer { text-align:center; font-size:var(--text-xs); color:var(--ink-quiet); margin-top:14px; padding-top:11px; border-top:1px solid var(--rule); }
footer a { color:var(--link); }
@media (max-width:720px){ .lx-panes{ flex-direction:column; } .lx-panes.is-both .lx-pane{ min-height:280px; } }`;

// Only a streamed ?url= page carries these two, so the idle shell keeps its bytes.
export const LENS_WAIT_CSS = `/*min*/
/* What a ?url= visitor reads while the scan runs. It lies over the box the panes
   fill, which is 560px tall either way, so the swap moves nothing. The panes stay
   unpainted until all three have parsed: one painted by halves dropped its text
   16px on 5 of 12 slow 4G loads (2026-12-26). LENS_DONE_CSS ends both. */
.lx-panes { position:relative; }
.lx-vs { position:relative; min-height:240px; }
.lx-wait { position:absolute; inset:0; margin:0; overflow-wrap:anywhere; }
.lx-wait ~ .lx-pane { visibility:hidden; }
.lx-wait ~ .lx-vs-note, .lx-wait ~ .lx-vs-grid, .lx-wait ~ .lx-vs-headline { visibility:hidden; }
/* The finished page scrolls and the waiting one is too short to, so its scrollbar is
   drawn from the start. Arriving with the panes, it narrowed the text by 16px. */
#main { overflow-y:scroll; }
/* The desktop is sent ahead of the window here, and Tab still takes it after, as on
   every page: 16 stops to the address box, where source order makes it 40 (Chrome 159,
   2026-12-26). WebKit and Firefox have no reading-order and keep the skip link. */
body { reading-flow:source-order; }
#axp-icons, #axp-taskbar { reading-order:1; }
/* A stream cut short leaves Chrome and WebKit parsing for good, so no script on
   the page can report it (Chrome 159, WebKit 27.2, 2026-12-26). This clock can. The
   35 seconds the line names clears the scan's own deadlines end to end, 31.5: 8 for
   the page, 10 for the two agents.md tries, 5 for a declared sitemap, 5 for Markdown
   negotiation and 3.5 for Clef. */
.lx-late { display:block; margin-top:8px; visibility:hidden; --lx-late-after:10s; animation:lx-late 0s var(--lx-late-after) forwards; }
@keyframes lx-late { to { visibility:visible; } }
`;

/** Follows the last pane down the stream. A sheet rather than a :has() rule, so a
 *  browser without :has() drops the waiting line too. */
export const LENS_DONE_CSS = ".lx-wait{display:none}.lx-wait~.lx-pane{visibility:visible}#main{overflow-y:auto}";

/** Same closer for streamed ?url=A&vs=B comparisons, releasing the #lx-vs box height. */
export const LENS_VS_DONE_CSS = ".lx-wait{display:none}.lx-wait~*{visibility:visible}.lx-vs{min-height:0}#main{overflow-y:auto}";
