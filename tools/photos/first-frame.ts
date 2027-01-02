// first-frame.ts: what the desktop shell has to know about THIS browser before
// it is painted. gen-desktop-partial.ts compiles firstFrame() into the inline
// script that ends the taskbar, and DESKTOP_HOLD keeps the first frame back
// until that script has parsed.
//
// The shell ships as one set of bytes to everybody, so it can't carry the
// visitor's clock, platform, sound setting, history or scroll position. nav.js
// filled those in from boot() until 2027-01-02, and boot() waits two frames so
// the page can paint first. Every load therefore painted twice: on a reload of
// 10 production pages "Ctrl K" became "Cmd K" and slid all 11 pins 4px, Back
// and Forward dimmed, and the clock, the speaker and the pressed pin appeared,
// each one frame after first paint. A reader who had scrolled saw the top of
// the page, then their place in it.
//
// Each rule is written here once. nav.js owns the listeners and calls these
// same functions when something changes, through window.axpShell.
//
// It runs as a classic inline script in every browser, so firstFrame() may use
// nothing outside its own body.
export type Shell = {
  /** The Run shortcut as this platform writes it. */
  kbd: string;
  /** Whether the visitor turned sounds on, read once from storage. */
  soundOn: boolean;
  /** The folder above this page, where Back goes when there is no history. Empty on the homepage. */
  up: string;
  canGoBack: () => boolean;
  history: () => void;
  sound: (on: boolean) => void;
  clock: () => void;
  /** Where this page's scroll position and island heights are kept between reloads. */
  scrollKey: string;
  /** The element that scrolls, or null before it has parsed. */
  scroller: () => Element | null;
  restoreScroll: () => void;
};

declare global {
  interface Window {
    axpShell?: Shell;
  }
}

export function firstFrame() {
  const D = document;
  const path = location.pathname;

  // ASCII on purpose: no font in the Luna stack has the Command glyph, and the
  // fallback search for it cost the first layout ~15 ms at 4x CPU (2026-12-17).
  const agent = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const kbd = /Mac|iPhone|iPad|iPod/i.test((agent && agent.platform) || navigator.platform || navigator.userAgent) ? "Cmd K" : "Ctrl K";
  const label = D.querySelector("#axp-start .axp-kbd");
  if (label) label.textContent = kbd;

  // XP taskbar truth: the app in front sits depressed. The first path segment
  // names the section, so a garage subpage keeps the garage button pressed.
  const section = "/" + path.split("/")[1];
  if (section !== "/")
    for (const pin of D.querySelectorAll(".axp-pin"))
      if ("/" + (pin.getAttribute("href") || "").split("/")[1] === section) {
        pin.classList.add("cur");
        pin.setAttribute("aria-current", "page");
      }

  // Formatted by hand: the first Intl object in a renderer loads ICU data, 8 to
  // 17 ms of a landing view (gotcha 92).
  const clock = () => {
    const face = D.getElementById("axp-clock");
    const now = new Date();
    const h = now.getHours();
    const m = now.getMinutes();
    if (face) face.textContent = (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m + (h < 12 ? " AM" : " PM");
  };

  let soundOn = false;
  try {
    soundOn = localStorage.getItem("axp-sound") === "on";
  } catch {
    // Storage throws in private mode and when blocked; sound stays off.
  }
  const sound = (on: boolean) => {
    const button = D.getElementById("axp-sound");
    const image = button && button.querySelector("img");
    if (!button || !image) return;
    button.hidden = false; // the partial ships it hidden: sounds need JS
    button.className = on ? "" : "muted";
    button.title = on ? "Sounds on (click to mute)" : "Sounds off (click to unmute)";
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", String(!on));
    // "?on" gives the second picture its own address. Safari goes on drawing the
    // old one when only an <img>'s #fragment changes (macOS 27.4 beta, 2026-12-26).
    const src = (image.getAttribute("src") || "").replace(/[?#].*/, "") + (on ? "?on#tray-sound-on" : "#tray-sound-off");
    if (image.getAttribute("src") !== src) image.setAttribute("src", src);
  };

  // The tray icon that says an agent can drive this page. nav.js shows it once
  // tools have registered and remembers that for the tab, so the next page can
  // show it in the first frame. This document still has to have the API itself.
  const agents = D.getElementById("axp-webmcp");
  try {
    if (agents && sessionStorage.getItem("axp-webmcp") && ("modelContext" in D || "modelContext" in navigator)) agents.hidden = false;
  } catch {
    // Storage throws when blocked; nav.js shows the icon a moment later instead.
  }

  // Capability, not presence: Kitesurf ships a `navigation` with entries() and
  // no canGoBack (2026-08-12). Without the real thing both buttons stay live.
  const nav = window.navigation;
  // A probe on a live browser object, which has no I/O boundary to parse at.
  // oxlint-disable-next-line no-restricted-syntax
  const api = nav && typeof nav.canGoBack === "boolean" ? nav : null;
  const up = path.replace(/\/+$/, "").replace(/[^/]+$/, "");
  const canGoBack = () => (api ? api.canGoBack : history.length > 1);
  const syncHistory = () => {
    const back = D.querySelector<HTMLButtonElement>(".axp-histnav > .axp-back");
    const forward = D.querySelector<HTMLButtonElement>(".axp-histnav > .axp-fwd");
    if (!api || !back || !forward) return;
    back.disabled = !api.canGoBack && !up;
    back.title = api.canGoBack || !up ? "Back" : "Back to " + up;
    back.setAttribute("aria-label", back.title);
    forward.disabled = !api.canGoForward;
  };

  // Every page scrolls .window > .content except serendipity, whose .body holds
  // a fixed sidebar beside the .content that scrolls, so that one is asked for
  // first: a selector list returns the first match in DOCUMENT order, which is
  // the .body around it. A standalone note scrolls its textarea.
  const scroller = () =>
    D.querySelector("body > .window > .body > .content") ||
    D.querySelector("body > .window > .content, body > .window > .body") ||
    D.querySelector("main > .np-text");
  // nav.js saves [scrollTop, ...height of each island] here. Browsers don't
  // reliably restore an inner scroller on reload, so this does, and only on a
  // reload: a fresh visit starts at the top, and Back is bfcache's.
  const scrollKey = "axp-scroll:" + path;
  let saved: unknown = null;
  try {
    const entry = performance.getEntriesByType("navigation")[0];
    if (entry && "type" in entry && entry.type === "reload") saved = JSON.parse(sessionStorage.getItem(scrollKey) || "null");
  } catch {
    // Storage throws in private mode and when blocked; the page then opens at the top.
  }
  const [top, ...heights]: unknown[] = Array.isArray(saved) ? saved : [];
  // An island keeps the height it had until its rows arrive (luna.css drops the
  // floor once data-state leaves "pending"), so what follows it stays put.
  D.querySelectorAll<HTMLElement>("[data-island]").forEach((mount, i) => {
    if (!(Number(heights[i]) > 0)) return;
    mount.style.boxSizing = "border-box";
    mount.style.minHeight = Number(heights[i]) + "px";
  });
  let put = -1;
  const restoreScroll = () => {
    const pane = scroller();
    // A position this didn't set is the reader's own, and stays.
    if (!pane || !(Number(top) > 0) || (put >= 0 && pane.scrollTop !== put)) return;
    pane.scrollTop = Number(top);
    put = pane.scrollTop;
  };

  clock();
  sound(soundOn);
  syncHistory();
  restoreScroll();
  window.axpShell = { kbd, soundOn, up, canGoBack, history: syncHistory, sound, clock, scrollKey, scroller, restoreScroll };
}
