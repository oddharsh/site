// lens-boot.js — keep the complete server-rendered /lens idle shell idle unless
// this browser exposes WebMCP. The full client arrives for URL state, a
// persisted non-default view, or the first interaction with the Lens UI. A
// WebMCP browser loads only the small page-tool registrar while idle; each tool
// hydrates the full client on its first call. Capture listeners replay the first
// human action after import(), so a cold click cannot race the client that owns it.
// They are bound to the Lens content root rather than the document, so the
// desktop shell's own controls never wait on a module they do not use.
(() => {
  "use strict";

  var app: Promise<void> | null = null;
  var ready = false;
  var replaying = false;
  // Import this BEFORE lens.js in a WebMCP browser. The registrar installs the
  // one narrow handoff through which the full client gives it live handlers;
  // ordering the promises here makes that handoff race-free even when a person
  // clicks while the registrar is still crossing the wire.
  var pageTools =
    document.modelContext || navigator.modelContext
      ? import("/lens-webmcp.js").catch(() => {
          return null;
        })
      : null;

  function load() {
    if (app) return app;
    var loading = Promise.resolve(pageTools)
      .then(() => {
        // @ts-expect-error — a CACHE-BUSTED specifier. "/lens.js?v=1" is a real URL
        // the browser resolves and no path mapping can match. Pointing tsc at the
        // file instead answers "is not a module", because lens.js is a classic
        // script IIFE, and the fix for THAT would be adding an `export {}` that
        // changes it from script scope to module scope for a type checker. This is
        // a side-effect import. @ts-expect-error rather than @ts-ignore so it fails
        // the day the situation changes.
        return import("/lens.js?v=1");
      })
      .then(
        () => {
          ready = true;
        },
        (error: unknown) => {
          app = null;
          throw error;
        },
      );
    app = loading;
    return loading;
  }

  function hasClientState() {
    var params = new URLSearchParams(location.search);
    if (
      ["url", "vs", "view", "lens", "cf"].some((key) => {
        return params.has(key);
      })
    )
      return true;
    try {
      var saved = localStorage.getItem("lx-mode");
      return !!saved && saved !== "both";
    } catch (error) {
      return false;
    }
  }

  var hasCommands = "commandForElement" in HTMLButtonElement.prototype;

  function isNativeDialogControl(el) {
    if (!el) return false;
    if (el.closest('form[method="dialog"]')) return true;
    return hasCommands && el.hasAttribute("commandfor");
  }

  function control(event) {
    var el = event.target && event.target.closest && event.target.closest("button,input,select,textarea,a[data-url],a[data-vs-pair]");
    return el && !isNativeDialogControl(el) ? el : null;
  }

  function warm(event) {
    if (control(event)) load().catch(() => {});
  }

  function click(event) {
    var el = event.target && event.target.closest && event.target.closest("button,a[data-url],a[data-vs-pair]");
    if (!el || ready || replaying || isNativeDialogControl(el)) return;
    if (el.tagName === "A" && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var replay = () => {
      replaying = true;
      el.click();
      replaying = false;
    };
    load().then(replay, replay);
  }

  function submit(event) {
    if (ready || replaying) return;
    if (event.target && event.target.method === "dialog") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var form = event.target;
    var submitter = event.submitter;
    var replay = () => {
      replaying = true;
      form.requestSubmit(submitter || undefined);
      replaying = false;
    };
    // A failed import still replays into the form's native GET fallback.
    load().then(replay, replay);
  }

  // SCOPED TO THE LENS UI, never to the document, and that is the whole reason
  // this block reads the DOM before it listens. `click` runs in the capture
  // phase and calls stopImmediatePropagation, so whatever it matches, no other
  // handler sees until the client has loaded. The desktop shell owns real
  // <button> elements of its own: nav.js injects Back and Forward into every
  // window title bar, which lives OUTSIDE .content. On the document those were
  // swallowed too, so the first press of Back on the idle shell downloaded the
  // whole Lens client before the browser would navigate, a module the visitor
  // was leaving the page to avoid needing. Scoping is default-deny: a control
  // the shell grows later sits outside this root and passes straight through.
  var form = document.getElementById("lx-form");
  var root = form && (form.closest(".content") || form.parentNode);
  if (!root) return; // no Lens UI here, and lens.js bails on the same element

  root.addEventListener("pointerover", warm, { passive: true });
  root.addEventListener("focusin", warm, { passive: true });
  root.addEventListener("click", click, true);
  root.addEventListener("submit", submit, true);

  // WebMCP discovery happens before interaction, so register the six lightweight
  // definitions now. Their handlers call load() only when an agent invokes one.
  // Keep the ordinary cold shell lazy and hydrate saved/deep-linked state as before.
  if (pageTools)
    pageTools
      .then((wm) => {
        return wm && wm.boot(load);
      })
      .catch(() => {});
  if (hasClientState()) load().catch(() => {});
})();
