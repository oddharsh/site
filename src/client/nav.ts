// nav.js — site-wide XP "Luna" shell enhancer.
//
// The build/compiler puts the desktop icons and taskbar in every document. This
// shared deferred script adopts that one DOM contract and wires behavior; it does
// not carry a second shell constructor. Run and tray balloons arrive as separate
// first-interaction modules, while their static links remain usable without JS.
//
// • Taskbar (fixed, bottom): Start orb · pinned profile "apps" · clock tray.
// • Start orb / ⌘K (Ctrl-K) opens the lazy Run dialog — a resto-mod of
//   the XP Run box: "Type the name of a page, photo, or profile…". Filters the
//   sitemap live; ↑/↓ + Enter to go, Esc to close.
// • Destinations: pages + garage entries + profiles live in nav-run.js;
//   photos load lazily from /images/manifest.json on first open, with
//   /images/alt.json captions as searchable labels (so "car" finds the Porsche).
//
// Native fonts only (via the page's --font-* tokens, with literal fallbacks), OKLCH
// colors, 1px bevels, squared corners, instant motion. honesty: every entry resolves
// to a real destination; nothing decorative pretends to be interactive.
(() => {
  var W = window as Window & typeof globalThis & { __axpNav?: boolean; webkitAudioContext?: typeof AudioContext };
  if (W.__axpNav) return;
  W.__axpNav = true;
  var D = document;
  // The speculation ledger's numerator (src/worker/speculation.ts, THE CLIENT
  // HALF); the header beacon the ledger was built around never shipped, so this
  // HEAD is the only activation it can count. A speculation pays off in two
  // shapes. A prerendered document becoming the page fires prerenderingchange,
  // so that case is registered here, before anything that waits on paint,
  // since a prerender is not painted until activated. And a navigation served
  // from a prefetch says so in its timing entry (deliveryType
  // "navigational-prefetch", activationStart 0), which the prerender event
  // alone would never see. A 2026-09-29 run read the shell's PRERENDER rule as
  // satisfied by a prefetch; Chrome 157 answers PrerenderingDisabledByDevTools
  // whenever a CDP session is attached to the page, which probably explains it.
  //
  // `s` says how far the speculation got before the click, which decides
  // whether starting it earlier could help. nav.js is deferred, so on a
  // prerender it runs once parsing ends, and activation reads readyState
  // "complete" (load fired) or "interactive" (subresources still loading). A
  // click that beat nav.js finds prerendering already false; a nonzero
  // activationStart is then the only sign, and it is checked before
  // deliveryType because a prerendered page reports "navigational-prefetch"
  // too. Measured 2026-11-13 in Chrome 157 with nav.js held 500 ms: 100 and
  // 300 ms of lead read "early", 700 and 2000 ms read "complete".
  var activated = (state: string) => {
    try {
      fetch("/ledger/prefetch?via=client&s=" + state + "&p=" + encodeURIComponent(location.pathname), {
        method: "HEAD",
        keepalive: true,
        credentials: "omit",
      }).catch(() => {});
    } catch {
      /* a metric must never break a page */
    }
  };
  if ((D as Document & { prerendering?: boolean }).prerendering) {
    D.addEventListener("prerenderingchange", () => activated(D.readyState), { once: true });
  } else {
    var navEntry = performance.getEntriesByType("navigation")[0];
    if (navEntry && "activationStart" in navEntry && navEntry.activationStart) activated("early");
    else if (navEntry && "deliveryType" in navEntry && navEntry.deliveryType === "navigational-prefetch") activated("prefetch");
  }
  // Delivery ledger. Defer all tab state until a prerender actually activates.
  function deliveryView() {
    try {
      const entry = performance.getEntriesByType("navigation")[0];
      if (!(entry instanceof PerformanceNavigationTiming)) return;
      const nav: PerformanceNavigationTiming & { activationStart?: number; contentEncoding?: string } = entry;
      const context = nav.serverTiming?.find((t) => t.name === "delivery")?.description;
      if (!context) return;
      const activation = nav.activationStart || 0;
      const mode = activation ? "prerender" : nav.deliveryType === "navigational-prefetch" ? "prefetch" : nav.transferSize ? "network" : "cached";
      let depth = 0,
        previous = "unknown";
      try {
        const key = "delivery-depth",
          now = Date.now();
        const [last, count, offer] = (sessionStorage.getItem(key) || "").split("|").map(Number);
        const next = nav.type === "navigate";
        const continued = count > 0 && now >= last && now - last < 1800000 && (!next || D.referrer.startsWith(location.origin + "/"));
        depth = continued ? Math.min(8, count + Number(next)) : 1;
        if (continued && next) previous = offer === 2 ? "held" : offer ? "yes" : "no";
        sessionStorage.setItem(key, [now, depth, mode === "cached" ? 0 : context.includes("|family|") ? 2 : Number(context.includes("|offer|"))].join("|"));
      } catch {
        depth = 0;
        previous = "unknown";
      }
      let sent = false;
      const report = () => {
        if (sent) return;
        sent = true;
        try {
          const mobile = (navigator as Navigator & { userAgentData?: { mobile: boolean } }).userAgentData?.mobile;
          const device = mobile === undefined ? "unknown" : mobile ? "mobile" : "desktop";
          const paint = performance.getEntriesByName("first-contentful-paint", "paint")[0];
          const values = [
            depth,
            nav.encodedBodySize,
            nav.decodedBodySize,
            nav.responseEnd - nav.responseStart,
            nav.responseStart,
            paint ? Math.max(0, paint.startTime - activation) : -1,
          ].map(Math.round);
          fetch("/ledger/delivery", {
            method: "POST",
            credentials: "omit",
            referrerPolicy: "no-referrer",
            keepalive: true,
            body: JSON.stringify({ context, view: [nav.type, mode, device, previous].join("|"), values, coding: nav.contentEncoding }),
          }).catch(() => {});
        } catch {
          /* The report is optional. */
        }
      };
      W.addEventListener("pagehide", report, { once: true });
      setTimeout(report, 1500);
    } catch {
      /* Navigation Timing and storage can be unavailable. */
    }
  }
  if ((D as Document & { prerendering?: boolean }).prerendering) D.addEventListener("prerenderingchange", deliveryView, { once: true });
  else deliveryView();
  // platform-aware shortcut label shown on the Start orb + Run dialog. The
  // keydown handler binds BOTH ⌘K and Ctrl-K; this is only what we DISPLAY, so
  // Mac users see Cmd K and everyone else sees Ctrl K. ASCII on purpose: no
  // font in the Luna stack has ⌘, and the fallback search for it cost the
  // first layout ~15 ms at 4x CPU (measured 2026-12-17).
  var uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  var IS_MAC = /Mac|iPhone|iPad|iPod/i.test((uaData && uaData.platform) || navigator.platform || navigator.userAgent || "");
  var KBD = IS_MAC ? "Cmd K" : "Ctrl K";

  // Run destinations and profiles live in /nav-run.js, transferred only when
  // someone opens the palette. Section artwork lives only in shell-data.ts;
  // the compiler already projected it into each taskbar pin's sprite image.
  var WRITING = null as any[] | null; // lazy: [{ label, path, hint, kind:'writing' }]
  var photosPromise = null as Promise<any> | null,
    writingPromise = null as Promise<any> | null;

  function tag(kind, o) {
    o.kind = kind;
    return o;
  }

  // pull the photo manifest (for /images/full/<file> paths) + alt captions (labels)
  function loadPhotos() {
    if (photosPromise) return photosPromise;
    photosPromise = Promise.all([
      fetch("/images/manifest.json")
        .then((r) => {
          return r.ok ? r.json() : null;
        })
        .catch(() => {
          return null;
        }),
      fetch("/images/alt.json")
        .then((r) => {
          return r.ok ? r.json() : {};
        })
        .catch(() => {
          return {};
        }),
    ]).then((res) => {
      var man = res[0],
        alt = res[1] || {};
      var photos = ((man && man.photos) || []).map((p) => {
        return tag("photo", {
          label: p.stem,
          path: "/images/full/" + encodeURI(p.full),
          hint: alt[p.stem] || "full-resolution photo",
          // the 400px AVIF tier the mobile grid already ships (~12KB), reused
          // by the Run preview card. Absolute + content-hashed in the manifest.
          thumb: p.thumb_small || p.thumb_avif || "",
        });
      });
      return photos;
    });
    return photosPromise;
  }

  // writing posts (for /writing/<slug> entries) — same lazy pattern as photos
  function loadWriting() {
    if (writingPromise) return writingPromise;
    writingPromise = fetch("/writing/posts.json")
      .then((r) => {
        return r.ok ? r.json() : [];
      })
      .catch(() => {
        return [];
      })
      .then((posts) => {
        WRITING = (posts || []).map((p) => {
          return tag("writing", { label: p.title || p.slug, path: "/writing/" + p.slug, hint: p.date ? "note · " + p.date : "note" });
        });
        return WRITING;
      });
    return writingPromise;
  }

  // ── styles: /luna.css (the Bliss SVG + every shell rule moved there) ────────

  // the shell's CSS lives in /luna.css now (readable, cacheable, present at
  // parse time — see the shell-rewrite phase A). Pages link it at the end of
  // <head>; this fallback only covers stale cached HTML from before the
  // extraction, injecting the same <link> so the desktop still dresses itself.
  // Guard matches BOTH the plain /luna.css and the build's hashed
  // /a/luna.<hash>.css (substring "luna."), so a hashed page is never double-linked.
  function ensureLunaCss() {
    if (D.querySelector('link[href*="luna."]') || D.getElementById("axp-css")) return;
    var l = D.createElement("link");
    l.rel = "stylesheet";
    l.href = "/luna.css";
    (D.head || D.documentElement).appendChild(l);
  }

  // ── interaction islands + shared state ───────────────────────────────────────
  var runPromise = null as Promise<any> | null,
    runApi: any = null;
  // Shared readers back both the lazy tray island and the lazy infotips.
  var sysData: any = null,
    updData: any = null;
  var trayPromise = null as Promise<any> | null,
    accZ = 40;

  function el(html): HTMLElement {
    var t = D.createElement("template");
    t.innerHTML = html.trim();
    var node = t.content.firstElementChild;
    if (!(node instanceof HTMLElement)) throw new Error("Shell template must produce an element");
    return node;
  }

  // ── XP-flavored sound: synthesized via Web Audio in /nav-sound.js, loaded
  // lazily only once sound is enabled and a chime actually plays. Default OFF
  // so there is never surprise audio; the choice persists in localStorage.
  var AXP_SND = (() => {
    var on = false,
      mod: { play: (name: string) => void } | null = null,
      loading: Promise<{ play: (name: string) => void } | null> | null = null;
    try {
      on = localStorage.getItem("axp-sound") === "on";
    } catch (e) {
      // Storage throws in private mode and when blocked; sound stays off.
    }
    function load() {
      if (!loading) {
        loading = import("/nav-sound.js").then(
          (m) => (mod = m),
          () => {
            loading = null;
            return null;
          },
        );
      }
      return loading;
    }
    return {
      on: () => on,
      set: (v) => {
        on = !!v;
        try {
          localStorage.setItem("axp-sound", on ? "on" : "off");
        } catch (e) {
          // Storage throws in private mode and when full; the choice then lasts this visit only.
        }
      },
      play: (name) => {
        if (!on) return;
        if (mod) mod.play(name);
        else
          void load().then((m) => {
            if (m && on) m.play(name);
          });
      },
    };
  })();

  function front(win) {
    win.style.zIndex = ++accZ;
  }
  // luna.css's SAFE AREAS insets in px: sa-t, sa-r, sa-b, sa-l, and taskbar-h (the bar
  // plus the home-indicator strip under it). They're registered as <length>, so the
  // computed value is resolved pixels; unregistered or absent reads 0, and the taskbar 30.
  function inset(name) {
    var v = parseFloat(getComputedStyle(D.documentElement).getPropertyValue("--" + name));
    return v > 0 ? v : 0;
  }
  function taskbarH() {
    return inset("taskbar-h") || 30;
  }
  function initRaise() {
    D.addEventListener(
      "pointerdown",
      (e) => {
        var win = e.target instanceof Element && e.target.closest(".window,.np-window,.axp-acc");
        if (!(win instanceof HTMLElement) || String(win.style.zIndex) === String(accZ)) return;
        front(win);
      },
      true,
    );
  }

  var STYLE_ASSETS = {
    "nav-run": "/nav-run.css",
    "nav-tray": "/nav-tray.css",
    "infotip": "/infotip.css",
  };
  var stylePromises = Object.create(null);
  function loadStyle(name) {
    if (stylePromises[name]) return stylePromises[name];
    stylePromises[name] = new Promise((resolve, reject) => {
      var link = D.createElement("link");
      link.rel = "stylesheet";
      link.href = STYLE_ASSETS[name];
      link.onload = resolve;
      link.onerror = () => {
        delete stylePromises[name];
        link.remove();
        reject(new Error(name + " styles failed"));
      };
      (D.head || D.documentElement).appendChild(link);
    });
    return stylePromises[name];
  }

  function loadRun() {
    if (!runPromise) {
      runPromise = Promise.all([loadStyle("nav-run"), import("/nav-run.js")]).then((loaded) => {
        var m = loaded[1];
        runApi = m.createRun({
          kbd: KBD,
          sound: AXP_SND,
          loadPhotos: loadPhotos,
          loadWriting: loadWriting,
          front: front,
          inset: inset,
          saver: runSaver,
          tips: () => {
            openTips(false).catch(() => {});
          },
        });
        return runApi;
      });
    }
    return runPromise;
  }
  function toggleRun(viaKeyboard) {
    if (runApi) {
      if (runApi.isOpen()) runApi.close();
      else runApi.open(viaKeyboard);
      return Promise.resolve();
    }
    return loadRun().then((api) => {
      api.open(viaKeyboard);
    });
  }

  // Behavior for the compiled taskbar. Shell presence is a build invariant:
  // nav.js enhances one DOM contract instead of carrying a second constructor.
  function wireTaskbar(bar) {
    var start = D.getElementById("axp-start");
    if (start instanceof HTMLAnchorElement) {
      var startHref = start.href;
      // platform-correct shortcut hint + title (the static partial ships Ctrl K;
      // Mac visitors get it rewritten here before they can notice)
      start.title = "Run — navigate the site (" + KBD + ")";
      [].forEach.call(start.querySelectorAll(".axp-kbd"), (k) => {
        k.textContent = KBD;
      });
      start.addEventListener("click", (e) => {
        e.preventDefault(); // the href is the JS-off floor; JS gets the palette
        // detail === 0 means the click came from the keyboard (Enter/Space on the
        // focused orb) rather than a pointer, so the ring is still wanted here.
        toggleRun(e.detail === 0).catch(() => {
          location.assign(startHref); // preserve the real /run fallback
        });
      });
      // Warm the island on hover intent, the same signal the homepage tooltip
      // loader binds to. The dwell before a click covers the fetch, so the
      // palette opens from memory instead of from the network. loadRun()
      // memoizes and toggleRun() awaits the same promise, so the click path is
      // unchanged and there is no captured event to replay. The catch resets it
      // so a failed warm leaves the click free to retry rather than inheriting a
      // permanently rejected promise. ⌘K deliberately gets nothing here: there
      // is no hover on the keyboard path, and warming on modifier-keydown would
      // fire for every ⌘R/⌘T/⌘C. Touch fires a synthetic pointerover while
      // scrolling past the taskbar (gotcha 10), so only a real hover counts.
      start.addEventListener(
        "pointerover",
        (e) => {
          if (e.pointerType !== "touch")
            loadRun().catch(() => {
              runPromise = null;
            });
        },
        { passive: true },
      );
    }
    // XP taskbar truth: the app that's in front sits DEPRESSED. Match the
    // current path's first segment against each pin's section (garage subpages
    // keep the garage button pressed; the homepage is the desktop — none).
    var seg = "/" + (location.pathname.split("/")[1] || "");
    [].forEach.call(bar.querySelectorAll(".axp-pin"), (p) => {
      var pinSeg = "/" + ((p.getAttribute("href") || "").split("/")[1] || "");
      var cur = seg !== "/" && pinSeg === seg;
      p.classList.toggle("cur", cur);
      if (cur) p.setAttribute("aria-current", "page");
      else p.removeAttribute("aria-current");
    });
    var sndBtn = D.getElementById("axp-sound");
    var sndImg = sndBtn && sndBtn.querySelector("img");
    var sndBase = sndImg ? (sndImg.getAttribute("src") || "").replace(/#.*$/, "") : "";
    if (sndBtn) sndBtn.hidden = false; // the partial ships it hidden: sounds need JS
    function paintSnd() {
      if (!sndBtn) return;
      var on = AXP_SND.on();
      sndBtn.className = on ? "" : "muted";
      sndBtn.title = on ? "Sounds on (click to mute)" : "Sounds off (click to unmute)";
      sndBtn.setAttribute("aria-label", sndBtn.title);
      sndBtn.setAttribute("aria-pressed", String(!on));
      if (sndImg && sndBase) sndImg.setAttribute("src", sndBase + (on ? "#tray-sound-on" : "#tray-sound-off"));
    }
    if (sndBtn) {
      sndBtn.addEventListener("click", () => {
        var next = !AXP_SND.on();
        AXP_SND.set(next);
        paintSnd();
        if (next) AXP_SND.play("tada");
      });
      paintSnd();
    }
    // each system-utility tray icon opens a brief XP balloon above itself. they stay
    // real <a href> so a modified click (⌘/Ctrl/Shift, or middle — which fires
    // auxclick, not click) still opens the full page in a new tab.
    [].forEach.call(bar.querySelectorAll(".axp-trayico"), (ic) => {
      ic.setAttribute("aria-haspopup", "dialog");
      ic.setAttribute("aria-expanded", "false");
      ic.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return; // let the browser navigate
        e.preventDefault();
        toggleTray(ic.getAttribute("data-kind"), ic).catch(() => {
          location.assign(ic.href); // a failed island load falls back to the real page
        });
      });
      // same hover warm as the Start orb, for the same reason. Unlike /run these
      // icons keep their page prerenders: each balloon carries a "full page"
      // link, so /security and /updates are destinations a visitor really reaches.
      ic.addEventListener(
        "pointerover",
        (e) => {
          if (e.pointerType !== "touch")
            loadTray().catch(() => {
              trayPromise = null;
            });
        },
        { passive: true },
      );
    });
    tickClock();
    // A hidden tab's timers are throttled, so the one pending for the next
    // minute can land late. Coming back into view re-reads the time at once.
    D.addEventListener("visibilitychange", () => {
      if (!D.hidden) tickClock();
    });
  }

  // Desktop icon positions are DELIBERATELY not persisted. The stored layout
  // was read back in states that couldn't honour it (luna hides #axp-icons
  // under 1024px; on the homepage luna itself lands after boot() runs), so what
  // came back was a stack rather than the arrangement anyone chose. Icons drag
  // freely within a visit and the shipped column is always what you open to.
  // One-shot sweep of the retired key so old visitors don't carry dead state.
  // Shipped 2026-07-22; safe to delete once returning visitors have cycled
  // through (any time after ~2027-07), because a leftover key with no reader
  // is inert, it just wastes a slot in someone's localStorage.
  try {
    localStorage.removeItem("axp-icons-pos");
  } catch (_) {
    // Storage throws in private mode and when blocked; and there's no old key to remove there.
  }

  // drag desktop icons around the wallpaper (transform-free: left/top).
  // a movement threshold distinguishes a drag from a click so links still open.
  function initIconDrag() {
    var icons = D.getElementById("axp-icons");
    if (!icons) return;
    var layer = icons;
    // ProMotion discipline: the gesture writes TRANSFORM only (pure compositor
    // move, promoted by .axp-dragging's will-change), and the final left/top is
    // committed once, on release. Writing left/top per pointermove forced a
    // layout every frame — visible as judder on 120Hz variable-refresh panels.
    var cur = null as HTMLElement | null,
      sx = 0,
      sy = 0,
      ox = 0,
      oy = 0,
      nx = 0,
      ny = 0,
      maxY = 0,
      moved = false;
    function mv(e) {
      if (!cur) return;
      var dx = e.clientX - sx,
        dy = e.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      cur.classList.add("axp-dragging");
      nx = Math.max(0, Math.min(ox + dx, innerWidth - 76));
      ny = Math.max(0, Math.min(oy + dy, maxY));
      cur.style.transform = "translate(" + (nx - ox) + "px," + (ny - oy) + "px)";
    }
    function up() {
      D.removeEventListener("pointermove", mv);
      if (cur && moved) {
        cur.style.left = nx + "px";
        cur.style.top = ny + "px";
        cur.style.transform = "";
        cur.classList.remove("axp-dragging");
      }
      cur = null;
    }
    icons.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      var a = e.target instanceof Element && e.target.closest(".axp-ico");
      if (!(a instanceof HTMLElement)) return;
      cur = a;
      moved = false;
      sx = e.clientX;
      sy = e.clientY;
      // the layer's height, not innerHeight: it starts below the HyperCam band
      maxY = layer.clientHeight - taskbarH() - 72;
      ox = parseFloat(a.style.left) || 0;
      oy = parseFloat(a.style.top) || 0;
      try {
        a.setPointerCapture(e.pointerId);
      } catch (_) {
        // Capture throws if the pointer lifted before this ran; the drag works without it.
      }
      D.addEventListener("pointermove", mv);
      D.addEventListener("pointerup", up, { once: true });
      D.addEventListener("pointercancel", up, { once: true });
    });
    // swallow the click that follows a real drag so the link doesn't navigate
    icons.addEventListener(
      "click",
      (e) => {
        if (moved) {
          e.preventDefault();
          e.stopPropagation();
          moved = false;
        }
      },
      true,
    );
  }

  // The taskbar clock, formatted by hand: XP's taskbar read "3:07 PM" and this
  // is that clock, whatever the visitor's locale. Intl.DateTimeFormat("en-US",
  // { hour: "numeric", minute: "2-digit" }) printed the same text until
  // 2026-11-10, and building it was the largest script cost on the first page
  // of a visit: 8 to 17 ms in Chrome on a workstation, 30 to 53 ms under 4x
  // CPU throttle (15 fresh loads across /about, /around and
  // /garage/hidden-flags), because the first Intl object in a renderer process
  // loads ICU data. Later pages in the same tab paid about 1 ms (gotcha 92 is
  // the Worker's half). Date rather than Temporal: they read the same wall clock, and Date
  // is the primitive every engine agrees on (a workerd build once shipped a
  // Temporal whose clock read epoch 0).
  //
  // Scheduled for the next minute boundary instead of polled: a 15s interval let
  // the taskbar sit up to 15s behind the minute it was showing.
  var clockTimer = 0;
  function tickClock() {
    var c = D.getElementById("axp-clock");
    if (!c) return;
    var now = new Date(),
      h = now.getHours(),
      m = now.getMinutes();
    c.textContent = (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m + (h < 12 ? " AM" : " PM");
    clearTimeout(clockTimer);
    clockTimer = W.setTimeout(tickClock, 60000 - now.getSeconds() * 1000 - now.getMilliseconds() + 20);
  }

  // Data is cached per page load. Keeping these readers in the core lets a tray
  // click and a later live infotip share one fetch without shipping render code.
  function loadSys(cb) {
    if (sysData) {
      cb(sysData);
      return;
    }
    fetch("/whoareyou.json", { headers: { accept: "application/json" } })
      .then((r) => {
        return r.ok ? r.json() : null;
      })
      .then((j) => {
        if (j && j.groups) sysData = j;
        cb(sysData);
      })
      .catch(() => {
        cb(null);
      });
  }
  function loadUpd(cb) {
    if (updData) {
      cb(updData);
      return;
    }
    fetch("/updates.json", { headers: { accept: "application/json" } })
      .then((r) => {
        return r.ok ? r.json() : null;
      })
      .then((j) => {
        if (j && j.items) updData = j;
        cb(updData);
      })
      .catch(() => {
        cb(null);
      });
  }
  // Is there ANY ModelContext to register into? Bare truthiness only, on both
  // hosts: `document` is where the spec and Chrome 152+ put it, `navigator` is
  // the older shape and the one a polyfill or a readiness scanner shims into a
  // browser with no native API. webmcp.js owns the object; this only decides
  // whether to spend the import.
  function hasModelContext() {
    return !!(D.modelContext || navigator.modelContext);
  }
  // Same shape as the two readers above, and it fetches nothing: the audit log
  // lives in webmcp.js's module scope, so this is a read of state this document
  // already holds. It resolves null when WebMCP never loaded, which is what the
  // balloon renders as "nothing has asked".
  function loadWebmcp(cb) {
    if (!hasModelContext()) {
      cb(null);
      return;
    }
    import("/webmcp.js").then(
      (m) => {
        cb(m.summary());
      },
      () => {
        cb(null);
      },
    );
  }
  function loadTray() {
    if (!trayPromise) {
      trayPromise = Promise.all([loadStyle("nav-tray"), import("/nav-tray.js")]).then((loaded) => {
        var m = loaded[1];
        return m.createTray({ sound: AXP_SND, loadSys: loadSys, loadUpd: loadUpd, loadWebmcp: loadWebmcp });
      });
    }
    return trayPromise;
  }
  function toggleTray(kind, ic) {
    return loadTray().then((tray) => {
      tray.toggle(kind, ic);
    });
  }

  // ── screen saver ────────────────────────────────────────────────────────────
  // One minute, well under XP's default "Wait: 10 minutes", because a visit to a
  // personal site is short and a saver nobody ever sees is not a feature. Scrolling,
  // typing and pointer movement all reset it, so an active reader never meets it.
  // The hot path is one timestamp store per input event: nothing is cleared or
  // re-armed while the visitor is active, and the one timer re-schedules itself
  // for whatever is left when it wakes early.
  // /nav-pipes.js is fetched only when the wait actually runs out, so a visitor
  // who never goes idle pays for a timer and nothing else.
  var SAVER_WAIT = 60 * 1000;
  var saverLast = 0,
    saverTimer = 0,
    saverOn = false;
  var saverPromise = null as Promise<any> | null;
  function saverPoke() {
    saverLast = performance.now();
  }
  function saverArm(ms) {
    clearTimeout(saverTimer);
    saverTimer = W.setTimeout(saverCheck, Math.max(1000, ms));
  }
  function saverCheck() {
    if (saverOn) return;
    var left = saverLast + SAVER_WAIT - performance.now();
    if (left > 0) {
      saverArm(left);
      return;
    }
    // a background tab is not an idle desktop; coming back to it counts as input
    if (D.hidden) {
      saverPoke();
      saverArm(SAVER_WAIT);
      return;
    }
    runSaver();
  }
  function runSaver() {
    if (saverOn) return;
    saverOn = true;
    if (!saverPromise)
      saverPromise = import("/nav-pipes.js").catch((e: unknown) => {
        saverPromise = null;
        throw e;
      });
    saverPromise
      .then((m) => {
        m.startPipes({
          onExit: () => {
            saverOn = false;
            saverPoke();
            saverArm(SAVER_WAIT);
          },
        });
      })
      .catch(() => {
        saverOn = false;
        saverPoke();
        saverArm(SAVER_WAIT);
      });
  }
  function initSaver() {
    ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"].forEach((t) => {
      W.addEventListener(t, saverPoke, { capture: true, passive: true });
    });
    // windows scroll internally here, and scroll does not bubble, so listen in
    // the capture phase to hear every scroller on the page
    D.addEventListener("scroll", saverPoke, { capture: true, passive: true });
    D.addEventListener("visibilitychange", saverPoke);
    saverPoke();
    saverArm(SAVER_WAIT);
  }

  // ── Tip of the Day ──────────────────────────────────────────────────────────
  // Opens by itself on a visitor's first page view of each local day. The key
  // holds the day it last opened, or "off" once "Show tips at startup" is
  // unticked, so a visitor who has seen today's tip pays for this one read and
  // never fetches /nav-tips.js. It is a tray balloon, so it shares the tray's
  // stylesheet. Automation reports navigator.webdriver, so the OG card
  // captures and the perf probes never photograph a tip over the page.
  var TIPS_KEY = "axp-tips";
  var tipsPromise = null as Promise<any> | null;
  function openTips(auto) {
    if (!tipsPromise) {
      tipsPromise = Promise.all([loadStyle("nav-tray"), import("/nav-tips.js")])
        .then((loaded) => {
          return loaded[1].createTips({ key: TIPS_KEY, kbd: KBD, sound: AXP_SND });
        })
        .catch((e: unknown) => {
          tipsPromise = null;
          throw e;
        });
    }
    return tipsPromise.then((tips) => {
      tips.open(auto);
    });
  }
  function initTips() {
    var seen = null as string | null;
    try {
      seen = localStorage.getItem(TIPS_KEY);
    } catch (_) {
      return;
    } // no storage: it would open on every page
    if (seen === "off" || seen === new Date().toDateString() || navigator.webdriver) return;
    var show = () => {
      // a prerendered or background page is not a visit yet, and marking the
      // day seen there would spend the tip on a page nobody looked at
      if ((D as Document & { prerendering?: boolean }).prerendering || D.hidden) {
        D.addEventListener("visibilitychange", show, { once: true });
        return;
      }
      var run = () => {
        if (!D.querySelector("dialog:modal")) openTips(true).catch(() => {});
      };
      if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 3000 });
      else setTimeout(run, 1500);
    };
    show();
  }

  // ⌘K / Ctrl-K anywhere
  D.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      toggleRun(true).catch(() => {
        location.assign("/run");
      });
    }
  });

  // ── compiled desktop layer + dragging ────────────────────────────────────────
  // grab a title bar → drag the window with TRANSFORM ONLY (no position change), so it
  // stays in normal flow and the page keeps scrolling. (the old version popped the
  // window to position:fixed, which collapsed a content page's flow and broke its
  // scroll.) base preserves any existing transform — e.g. the Run dialog's centering —
  // so it composes instead of jumping, which also makes the Run dialog draggable.
  // caption buttons + links are skipped so close/min/max keep working; touch scrolls.
  function initDrag() {
    var win = null as HTMLElement | null,
      sx = 0,
      sy = 0,
      base = "",
      r = null as DOMRect | null,
      topLayer = false,
      ceil = 8,
      bar = 30;
    // clamp so the title bar can't leave the desktop: the TOP is a hard wall (you
    // can't retrieve a window dragged off the top — there's no menu up there), and
    // the bar can't slide under the taskbar or fully off the sides either.
    function move(e) {
      if (!win || !r) return;
      var dx = e.clientX - sx,
        dy = e.clientY - sy;
      var vw = innerWidth,
        vh = innerHeight;
      // Ordinary windows are clamped by their TITLE BAR and are free to let their
      // body slide under the taskbar, which is what XP does and what reads right:
      // the taskbar's z-index 99999 covers them.
      var maxDy = vh - bar - 24 - r.top;
      // A /writing folder note is popover="manual", so it lives in the TOP LAYER,
      // and the top layer paints above every z-index there is — 99999 included.
      // Dragged down, it went OVER the taskbar instead of under it. No stacking
      // rule can fix that from CSS, so the honest fallback is to stop the whole
      // window at the taskbar: the note never crosses it, in either direction.
      // Always satisfiable — .np-note[popover] caps at 100dvh - 48 less both insets, which leaves
      // more room than the 38px (plus both insets) this needs, so maxDy never falls below the top wall.
      if (topLayer) maxDy = Math.min(maxDy, vh - bar - r.bottom);
      dy = Math.max(ceil - r.top, Math.min(dy, maxDy));
      dx = Math.max(60 - r.width - r.left, Math.min(dx, vw - 60 - r.left));
      // Land the window's corner on a device pixel. WebKit's PointerEvent.clientX
      // is a double, so a trackpad drag ends at offsets like 127.296875px, and the
      // transform outlives the drag. In Search (WKWebView, 2x) that left the whole
      // window resampled on screen: text sharpness fell 30% (Laplacian 23.3 to
      // 16.3, measured 2026-10-17), while whole and half pixels lost nothing.
      // WebKit's own snapshots never show it, only the screen does (gotcha 77).
      dx = onGrid(r.left + dx) - r.left;
      dy = onGrid(r.top + dy) - r.top;
      win.style.transform = base + "translate(" + dx + "px," + dy + "px)";
    }
    function onGrid(v) {
      var k = devicePixelRatio || 1;
      return Math.round(v * k) / k;
    }
    function up() {
      if (win) {
        win.classList.remove("axp-dragging");
        D.removeEventListener("pointermove", move);
        win = null;
      }
    }
    D.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") return; // let touch scroll the page, not drag
      if (e.pointerType === "mouse" && e.button !== 0) return;
      var b = e.target instanceof Element && e.target.closest(".title-bar,.np-titlebar,#axp-run .tb");
      if (!b || (e.target instanceof Element && e.target.closest("a,button,.controls,.np-controls,.x"))) return;
      var w = b.closest(".window,.np-window,#axp-run");
      if (!w) return;
      if (w.classList.contains("axp-max")) return; // a maximized window is pinned, not draggable
      var t = getComputedStyle(w).transform;
      base = t && t !== "none" ? t + " " : "";
      r = w.getBoundingClientRect();
      // :popover-open is the top-layer test — a popover only joins the top layer
      // while it is showing, and a hidden one can't be dragged anyway.
      topLayer = w.matches(":popover-open");
      // read the walls once per drag, not per pointermove: the top one clears the
      // status bar on a notched phone, the bottom one is the taskbar's real height.
      ceil = 8 + inset("sa-t");
      bar = taskbarH();
      w.classList.add("axp-dragging");
      win = w;
      sx = e.clientX;
      sy = e.clientY;
      try {
        b.setPointerCapture(e.pointerId);
      } catch (_) {
        // Capture throws if the pointer lifted before this ran; the drag works without it.
      }
      e.preventDefault();
      D.addEventListener("pointermove", move);
      D.addEventListener("pointerup", up, { once: true });
      D.addEventListener("pointercancel", up, { once: true });
    });
  }

  // The custom scrollbar widget retired in the phase-C follow-ups: luna.css
  // now styles the REAL scrollbar (::-webkit-scrollbar bevels + arrow buttons
  // in Chromium/WebKit; scrollbar-color in Firefox — the truthful thin
  // rendering). Styling any ::-webkit-scrollbar part also opts macOS out of
  // overlay bars, so the 16px XP bar is persistent exactly like the widget was.
  function initScrollbars() {
    // native bars are pure CSS now; the one JS job left is the scroll memory.
    // It has to watch the element that actually scrolls. Every page scrolls
    // .window>.content except serendipity, whose .body holds a fixed sidebar
    // and scrolls its inner .content (luna.css names the same exception for
    // the scrollbar), so that one is asked for first. A selector list alone
    // would not do: querySelector returns the first match in DOCUMENT order,
    // which is the .body around it.
    var main = D.querySelector("body > .window > .body > .content") || D.querySelector("body > .window > .content, body > .window > .body");
    if (!main) {
      var npw = D.querySelector("body > .np-window");
      if (npw) main = npw.querySelector(".np-text");
    }
    if (main) rememberScroll(main);
  }

  // The OS model scrolls .content internally, which browsers don't reliably
  // restore on reload (the no-store homepage re-renders; the geometry is JS-aware).
  // So persist scrollTop per-path in sessionStorage (per tab, survives reload,
  // clears on close) and restore it — but ONLY on a reload. Fresh navigations
  // start at top, and back/forward is left to the browser's bfcache. Cheap:
  // scrollend (or a throttle) to write, one read on boot.
  function rememberScroll(sc) {
    var key = "axp-scroll:" + location.pathname;
    var save = () => {
      try {
        sessionStorage.setItem(key, String(sc.scrollTop));
      } catch (e) {
        // Storage throws in private mode and when blocked; the page then reopens at the top.
      }
    };
    var nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
    if (nav && "type" in nav && nav.type === "reload") {
      var y = parseInt(sessionStorage.getItem(key), 10);
      if (y > 0) {
        var done = false;
        var restore = () => {
          if (done) return;
          sc.scrollTop = y;
          if (sc.scrollTop > 0) done = true;
        };
        requestAnimationFrame(restore); // once the scroller is laid out
        addEventListener("load", restore, { once: true }); // re-assert after images/fonts settle (scrollHeight final)
      }
    }
    if ("onscrollend" in sc) sc.addEventListener("scrollend", save, { passive: true });
    else {
      var t;
      sc.addEventListener(
        "scroll",
        () => {
          clearTimeout(t);
          t = setTimeout(save, 200);
        },
        { passive: true },
      );
    }
    addEventListener("pagehide", save); // catch a reload/close before scrollend fires
  }

  // ── resizable windows (bottom-right grip) ─────────────────────────────────────
  function initResize() {
    // CSS `resize: both` does the actual resizing and luna.css draws the dotted
    // grip via ::after. What remains is the one job the platform can't do:
    // pages clamp windows with their design max-width/height, which native
    // resize cannot exceed, so a gesture starting in the corner lifts the
    // clamps first.
    [].forEach.call(D.querySelectorAll(".window,.np-window"), (f) => {
      if (f.classList.contains("np-folder")) return; // folder hugs its content — not resizable
      f.addEventListener("pointerdown", (e) => {
        if (f.classList.contains("axp-max")) return;
        var r = f.getBoundingClientRect();
        if (r.right - e.clientX < 20 && r.bottom - e.clientY < 20) {
          f.style.maxWidth = "none";
          // A popover note is in the TOP LAYER, so the taskbar cannot cover it (see
          // initDrag) — the grip has to stop where the taskbar starts instead of
          // lifting the ceiling entirely. setProperty(..., "important") because
          // .np-note[popover]'s own max-height is !important, which is also why the
          // plain assignment below was already a no-op for these: the lift never
          // applied, yet a short note dragged down could still grow past the bar.
          if (f.matches(":popover-open")) f.style.setProperty("max-height", Math.max(120, innerHeight - taskbarH() - r.top) + "px", "important");
          else f.style.maxHeight = "none";
        }
      });
    });
  }

  // ── boot ────────────────────────────────────────────────────────────────────
  // The shell's Speculation Rules used to be built here and appended at boot.
  // Since 2026-09-30 they are a Speculation-Rules response header naming one
  // /a/ file built from SPECULATION in shell-data.ts (lib/security.ts), so they
  // reach every HTML response and arrive with the headers, before first paint.
  // They were an inline block in the generated chrome before that. See #338.

  // Instant "close": the close glyph means "up to aadhar.sh". When the window
  // was opened directly FROM the homepage, going back restores it from bfcache —
  // instant, zero network, no worker hit, no loading bar — instead of a fresh
  // no-store fetch of "/". Every other case falls through to the href (a normal
  // navigation to "/"). McMaster-Carr feel without prerendering the heaviest
  // page on every hover.
  //
  // The gate has to be "the entry BEHIND this one is home", not "the referrer is
  // home". A page that writes its own history — /lens pushes an entry per view
  // and lens tab — grows the stack without ever touching document.referrer, so
  // the referrer test kept passing while Back had turned into "undo my last tab
  // click". Close is a window control, not a Back button: it either lands on the
  // homepage or it doesn't fire. The Navigation API answers the real question
  // directly; where it's missing, require a stack that hasn't grown since load
  // (any in-page push disqualifies the shortcut) and let the plain href carry it.
  function initCloseBack() {
    var homeUrl = location.origin + "/";
    var lenAtLoad = history.length;
    function prevIsHome() {
      if (window.navigation && navigation.entries && navigation.currentEntry) {
        var i = navigation.currentEntry.index;
        if (i < 1) return false;
        var prev = navigation.entries()[i - 1];
        return !!prev && prev.url === homeUrl;
      }
      return D.referrer === homeUrl && history.length === lenAtLoad;
    }
    D.addEventListener("click", (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var a = e.target instanceof Element && e.target.closest("a.close");
      if (!a || history.length <= 1 || !prevIsHome()) return;
      e.preventDefault();
      history.back();
    });
  }

  // ── back/forward, close-to-home, and a real maximize, injected site-wide ──
  // History buttons call history.back()/forward() so every hop rides bfcache:
  // instant, no white flash (the homepage stays no-cache, never no-store, for
  // exactly this). Maximize toggles in-page state, so no navigation and no view
  // transition; the frame's ResizeObserver re-fits the scrollbar for free.
  function initWindowControls() {
    var win = D.querySelector("body > .window, body > .np-window");
    if (!win) return;
    var bar = win.querySelector(":scope > .title-bar, :scope > .np-titlebar");
    if (!bar) return;
    var home = (location.pathname.replace(/\/+$/, "") || "/") === "/";

    // The maximize state and the back/forward buttons are styled in luna.css, so
    // their rules are in place at first paint rather than when this runs. They
    // were an injected <style id="axp-wc-css"> here until the pair moved into the
    // HTML (see the history-nav block below).

    // close -> aadhar.sh on every non-home page. initCloseBack still upgrades the
    // click to history.back() when you actually arrived from home (bfcache, no flash).
    if (!home) {
      var closeA = bar.querySelector("a.close");
      if (closeA instanceof HTMLAnchorElement) {
        closeA.setAttribute("href", "/");
        closeA.title = "close to aadhar.sh";
        closeA.setAttribute("aria-label", "close to aadhar.sh");
      }
    }

    // back / forward, at the head of the title bar (excluded from title-bar drag
    // because they're <button>, which initDrag already skips).
    //
    // The pair SHIPS IN THE HTML now (gen-desktop-partial.ts HISTNAV_HTML, baked
    // into static pages by gen:shell and into Worker pages by lunaPage), and this
    // only wires it. It used to be created here, and since boot() runs two frames
    // after the static paint on purpose, every windowed page painted its caption,
    // then slid it ~50px right (65 of 65 pages under bun run cls). Creating it is
    // kept as the fallback for a renderer that has not baked it, so a missing bake
    // costs a layout shift rather than the buttons.
    //
    // A window may opt out with data-no-histnav; the /terminal console was the one that
    // did. Back and Forward are BROWSER controls: on a document window they
    // read as the window's own chrome, but on a console they read as a terminal
    // running inside Internet Explorer, which is the opposite of the illusion.
    // Opting out here rather than by giving that window a different title-bar
    // class keeps drag, resize, maximize and close-to-home, which a console
    // window still wants — those are OS chrome, not browser chrome.
    var hn = bar.querySelector(":scope > .axp-histnav");
    if (!hn && !win.hasAttribute("data-no-histnav")) {
      hn = el(
        '<span class="axp-histnav"><button type="button" class="axp-back" aria-label="Back" title="Back"></button><button type="button" class="axp-fwd" aria-label="Forward" title="Forward"></button></span>',
      );
      bar.insertBefore(hn, bar.firstChild);
    }
    if (hn) {
      var bBtn = hn.querySelector(".axp-back"),
        fBtn = hn.querySelector(".axp-fwd");
      if (!(bBtn instanceof HTMLButtonElement) || !(fBtn instanceof HTMLButtonElement)) return;
      var backButton = bBtn,
        forwardButton = fBtn;
      // Back's PARENT fallback: with no history behind this page (a cold
      // arrival, a shared link), Back walks UP the path instead of sitting
      // blank — /lwe/vigenere goes to /lwe/, /garage/wire to /garage/,
      // /around to /. Real history always wins (it rides bfcache, ~0ms);
      // the fallback only fires when there is nothing to go back TO. On
      // the homepage there is no parent, so Back stays disabled there.
      var parentPath = location.pathname.replace(/\/+$/, "").replace(/[^/]+$/, "") || "/";
      var atRoot = (location.pathname.replace(/\/+$/, "") || "/") === "/";
      // CAPABILITY, not presence. Kitesurf, Cloudflare's agent browser, ships a
      // `navigation` stub carrying entries() and currentEntry and nothing else:
      // no canGoBack, no addEventListener. So every `if (window.navigation)`
      // here passed, and the listener line below THREW, which took out the rest
      // of this function. Measured 2026-08-12 against the public Kitesurf CDP:
      // the maximize control never wired on any of six pages, while a Chrome
      // control wired it on all six. Ask for the member each branch actually
      // uses, so a partial implementation degrades to the history fallback
      // rather than crashing past it.
      // Same: feature detection on the Navigation API, which older engines omit.
      // oxlint-disable-next-line no-restricted-syntax
      var navApi = window.navigation && typeof navigation.canGoBack === "boolean" ? navigation : null;
      var realBack = () => {
        return navApi ? navApi.canGoBack : history.length > 1;
      };
      backButton.addEventListener("click", () => {
        if (realBack()) history.back();
        else if (!atRoot) location.href = parentPath;
      });
      forwardButton.addEventListener("click", () => {
        history.forward();
      });
      var sync = () => {
        if (!navApi) return; // no Navigation API -> leave both enabled
        var rb = navApi.canGoBack;
        backButton.disabled = !rb && atRoot; // parent fallback keeps it live elsewhere
        backButton.title = rb || atRoot ? "Back" : "Back to " + parentPath;
        backButton.setAttribute("aria-label", backButton.title);
        forwardButton.disabled = !navApi.canGoForward;
      };
      sync();
      // Capability probe on a live browser object, not a wire value: there is no
      // boundary to parse, only an API the engine either implements or does not.
      // oxlint-disable-next-line no-restricted-syntax
      if (navApi && typeof navApi.addEventListener === "function") navApi.addEventListener("currententrychange", sync);
      addEventListener("pageshow", sync); // re-sync after a bfcache restore
    }

    // maximize / restore the page window. Every page and Worker renderer
    // authors the page window's .max as a native <button> since #1039, so
    // Enter, Space, focus and the role are the platform's and this only wires
    // the click. The two .max left as spans (a /writing popover note, and cal
    // on its standalone host, where nav.js never loads) are the ones nothing
    // wires, so a span is skipped rather than dressed up as a button.
    var maxBtn = bar.querySelector(".max");
    if (maxBtn instanceof HTMLButtonElement && !maxBtn.dataset.axpWired) {
      var maximizeButton = maxBtn;
      maximizeButton.dataset.axpWired = "1";
      maximizeButton.setAttribute("aria-label", "Maximize");
      maximizeButton.title = "Maximize";
      maximizeButton.addEventListener("click", () => {
        var on = win.classList.toggle("axp-max");
        maximizeButton.setAttribute("aria-label", on ? "Restore" : "Maximize");
        maximizeButton.title = on ? "Restore" : "Maximize";
      });
    }
  }

  // ── XP infotips, on the chrome AND the content ──────────────────────────────
  // Almost everything here already carries a `title`, which buys the OS tooltip:
  // one line, in the system font, after a delay nobody chose. Windows itself was
  // richer than that — an Explorer infotip named a folder's contents, and the
  // tray's tooltips were live readouts — so /infotip.js re-draws them in Luna
  // and gives the ones with something to say the room to say it.
  //
  // The rule is now the short one: ANY [title] is a tip, wherever it lives. A
  // titled citation link on an /lwe page and a taskbar button are the same
  // promise to a visitor, and the old shell-only list meant that promise was
  // kept in the chrome and broken two inches lower. What the shell selectors
  // below still buy is the title-LESS chrome (the clock has no attribute to
  // read) and the families whose card is built from live state rather than from
  // the string.
  //
  // Same bargain the homepage strikes with tooltip.js: the loader stays here so
  // it can catch the very first hover, the implementation arrives lazily, and a
  // visitor who never points at anything (or points with a finger) transfers
  // none of it. The module's own 400ms dwell is what hides the load — the
  // import runs during the wait, so a cold first infotip lands about when a
  // warm one would.
  var INFOTIP_TARGETS = [
    "#axp-start",
    ".axp-pin",
    ".axp-trayico",
    "#axp-sound",
    "#axp-clock",
    ".axp-ico",
    "[data-tip]", // opt-in for a control with no native tip
    "[title]", // and everything the platform already tips
  ].join(",");
  // Four richer surfaces got here first, and each one already draws its own card
  // from the same engine: the photo/track/artist/car island (tooltip.js), the
  // /lens glossary (lens.js), and serendipity's event covers. A plain tip on top
  // of any of them is two popovers for one hover. `.lx-term` matters most: those
  // ship a `title` as their no-JS fallback and lens.js strips it once its own
  // surface is live, so without this the race between two lazy modules would
  // decide whether you got the good card or the flat one.
  var INFOTIP_SKIP = ".lx-term,.photos a,.np-list li,.np-artist-link,.car-link,.ev[data-cover],iframe";
  function initInfotips() {
    if (!window.matchMedia || matchMedia("(hover: none)").matches || matchMedia("(pointer: coarse)").matches) return;
    var mod: any = null,
      pending = null as Promise<any> | null;
    // ONE implementation of "what was hovered", handed to the module rather than
    // restated there. Two copies of a rule this shape is how a loader and its
    // module come to disagree about which elements have a tip — and the symptom
    // would be a tooltip that works everywhere except wherever you looked first.
    var targetFor = (n) => {
      var t = n && n.closest ? n.closest(INFOTIP_TARGETS) : null;
      return t && !t.closest(INFOTIP_SKIP) ? t : null;
    };
    var load = () => {
      if (mod) return;
      // hoist.js is infotip.js's one static import, so the parser cannot
      // discover it until infotip.js has landed — the same serialized second
      // fetch that cost the homepage a round trip through tooltip.js (measured
      // 2026-07-27, see build.ts's STRING_ASSETS note). Kicking it off here
      // runs the two in parallel; the result is unused on purpose, since the
      // module cache is what the static import hits, and on the homepage it is
      // usually already warm from tooltip.js.
      import("/hoist.js").catch(() => {});
      mod = Promise.all([loadStyle("infotip"), import("/infotip.js")])
        .then((loaded) => {
          var m = loaded[1];
          // These are nav.js's own readers, so a tray infotip and its click-balloon
          // share one fetch per page rather than race for it.
          m.start({
            find: targetFor,
            initial: pending,
            kbd: KBD,
            load: { sys: loadSys, upd: loadUpd, writing: loadWriting },
          });
          pending = null;
          // These three exist only to catch the hover that arrives before the
          // module does, and the module runs its own listeners now. Since the
          // selector matches every titled element on the page, leaving them
          // attached would run a second `closest()` walk per pointerover for the
          // rest of the session, on a path that fires on every element boundary
          // the cursor crosses. Retiring them is the whole reason they are named.
          D.removeEventListener("pointerover", onOver);
          D.removeEventListener("pointerout", onOut);
          D.removeEventListener("focusin", onFocus);
        })
        .catch(() => {
          mod = null;
          pending = null;
        });
    };
    function onOver(e) {
      var t = targetFor(e.target);
      if (!t) return;
      pending = { target: t, clientX: e.clientX, clientY: e.clientY, at: Date.now() };
      load();
    }
    function onOut(e) {
      if (pending && targetFor(e.target) === pending.target && targetFor(e.relatedTarget) !== pending.target) pending = null;
    }
    function onFocus(e) {
      var t = targetFor(e.target);
      if (!t) return;
      try {
        if (!t.matches(":focus-visible")) return;
      } catch (_) {
        // Engines without :focus-visible throw here, and their focus still gets the tip.
      }
      pending = { target: t, focus: true };
      load();
    }
    D.addEventListener("pointerover", onOver, { passive: true });
    D.addEventListener("pointerout", onOut, { passive: true });
    D.addEventListener("focusin", onFocus);
  }

  // ── hold Alt for the exact value ────────────────────────────────────────────
  // A rounded figure that knows its exact self carries it as
  // <data value="4,182,733 bytes">4.0 MB</data>; holding Alt (Option on a Mac)
  // shows every value on the page and letting go puts the rounding back. The
  // markup is the opt-in, so nothing is computed here and nothing is guessed:
  // a figure with no <data> around it simply stays as written. XP hid its
  // keyboard underlines until Alt the same way, detail for whoever asks for it.
  //
  // Tooltips render while the key may already be down, so the observer swaps
  // whatever appears mid-hold, and it only exists for the length of the hold.
  function initExact() {
    var held = false,
      showed = false,
      mo = null as MutationObserver | null;
    var swap = (root) => {
      var list = root.querySelectorAll ? root.querySelectorAll("data[value]") : [];
      for (var i = 0; i < list.length; i++) {
        var d = list[i];
        if (d instanceof HTMLDataElement && d.dataset.shown == null && d.value) {
          d.dataset.shown = d.textContent || "";
          d.textContent = d.value;
          showed = true;
        }
      }
    };
    var set = (on) => {
      if (on === held) return;
      held = on;
      if (on) showed = false;
      D.documentElement.classList.toggle("exact", on);
      if (on) {
        swap(D);
        mo = new MutationObserver((recs) => {
          recs.forEach((r) =>
            r.addedNodes.forEach((n) => {
              if (n.nodeType === 1) swap(n);
            }),
          );
        });
        mo.observe(D.body, { childList: true, subtree: true });
        return;
      }
      if (mo) {
        mo.disconnect();
        mo = null;
      }
      var list = D.querySelectorAll<HTMLElement>("data[data-shown]");
      for (var i = 0; i < list.length; i++) {
        var d = list[i];
        d.textContent = d.dataset.shown || "";
        delete d.dataset.shown;
      }
    };
    D.addEventListener("keydown", (e) => {
      if (e.key === "Alt" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey) set(true);
      else if (held && e.key !== "Alt") set(false);
    });
    D.addEventListener("keyup", (e) => {
      if (e.key !== "Alt" || !held) return;
      var swallow = showed;
      set(false);
      // Firefox on Windows raises its menu bar when a bare Alt comes back up.
      // Only a hold that actually showed something swallows that.
      if (swallow) e.preventDefault();
    });
    // Alt-Tab away and the keyup lands in another window.
    addEventListener("blur", () => set(false));
  }

  // ── islands that load as the reader nears them ──────────────────────────────
  // A page declares a script first paint doesn't need as
  //   <script type="island" src="/quiz.js" data-near="#luq"></script>
  // A script element with a non-JavaScript type is a data block, so the parser
  // never fetches it, and the build's src= rewrite still points it at /a/.
  // Here it loads once its data-near element comes within a screen and a half
  // of the scroller's view, or at once on a hover or focus inside that element.
  // quiz.js and lwe/ask.js were plain defer scripts until 2026-12-02: 6.0 KiB
  // gzip fetched on every LWE page load for widgets at the bottom of the page.
  //
  // Kept outside boot() because an island belongs to the page, not to the
  // desktop shell. The scroller is luna.css's, found by selector for the reason
  // quiz.ts gives beside its own observer (WebKit runs deferred scripts before
  // a non-blocking sheet applies, so computed overflow reads visible).
  function initIslands() {
    var tags = D.querySelectorAll<HTMLScriptElement>('script[type="island"][src]');
    for (var i = 0; i < tags.length; i++) armIsland(tags[i]);
  }
  function armIsland(tag: HTMLScriptElement) {
    var near = tag.dataset.near ? D.querySelector(tag.dataset.near) : null;
    var io: IntersectionObserver | null = null;
    var loaded = false;
    var load = () => {
      if (loaded) return;
      loaded = true;
      if (io) io.disconnect();
      if (near) {
        near.removeEventListener("pointerover", load);
        near.removeEventListener("focusin", load);
      }
      var script = D.createElement("script");
      script.type = "module";
      script.src = tag.getAttribute("src") || "";
      tag.after(script);
    };
    // A page whose marker is missing still gets its island, just not lazily.
    if (!near || !("IntersectionObserver" in window)) return load();
    near.addEventListener("pointerover", load, { passive: true });
    near.addEventListener("focusin", load);
    io = new IntersectionObserver(
      (entries) => {
        for (var i = 0; i < entries.length; i++) if (entries[i].isIntersecting) return load();
      },
      { root: near.closest(".window > .content") || D.body, rootMargin: "150% 0px" },
    );
    // Watch the fold around the marker, as quiz.ts does. An empty #luq is 0 px
    // tall at the fold's bottom edge, and WebKit clips it out of the fold there:
    // it was never reported on 15 of the 26 quiz pages at 390 px (Playwright
    // WebKit 27.2, 2026-12-27).
    io.observe(near.closest(".fold") || near);
  }

  function boot() {
    var bar = D.getElementById("axp-taskbar");
    if (!bar || !D.getElementById("axp-desktop")) return;
    ensureLunaCss();
    wireTaskbar(bar);
    initDrag();
    initRaise();
    initIconDrag();
    initScrollbars();
    initResize();
    initCloseBack();
    initWindowControls();
    initInfotips();
    initSaver();
    initTips();
    initExact();
  }
  function bootAfterStaticPaint() {
    // Generated/static pages and Worker-rendered shells already carry the desktop
    // and taskbar markup plus race-proof geometry in HTML. nav.js only ENHANCES
    // that shell (dragging, Run, clock, controls), so let its useful content paint
    // before doing the DOM wiring. Two frames guarantee one complete static paint.
    // A prerendered document does not run animation frames while hidden. Enhance its
    // already-SSR'd shell now, so activation inherits a fully wired desktop instead
    // of paying both frames on the click that activates the prerender.

    var prerenderDocument: Document & { prerendering?: boolean } = D;
    if (prerenderDocument.prerendering) return boot();
    requestAnimationFrame(() => requestAnimationFrame(boot));
  }
  // WebMCP: put this origin's tools into the browser-local catalog ourselves.
  // Cloudflare's injected bridge already does this on most pages, and it cannot
  // be the whole story for two measured reasons: it never runs on the homepage,
  // whose dcz delta reconstructs a document with the injected tag missing, and
  // the browser discards every annotation except readOnlyHint on the way in, so
  // a page-driven agent cannot tell a tool that WRITES from one that reads.
  // webmcp.js carries that information through the description instead and gates
  // the writers on a human. It skips any name the bridge already claimed.
  //
  // Scheduled on idle and kept OUTSIDE boot(), because the tool catalog belongs
  // to the origin rather than to the desktop shell: a page with no taskbar still
  // has tools worth advertising.
  function bootWebmcp() {
    if (!hasModelContext()) return; // no WebMCP here; do not spend the fetch
    import("/webmcp.js")
      .then((m) => {
        // The tray icon ships hidden (shell-data.ts says why). Showing it is the
        // page telling the visitor, in the place XP puts running things, that an
        // agent can drive this document. The badge then counts what one actually
        // did, so the icon means "possible" and the number means "happened".
        var ico = D.getElementById("axp-webmcp");

        var badge: HTMLSpanElement | null = null;
        function paint() {
          var s = m.summary();
          if (!ico || !s.registered) return;
          ico.hidden = false;
          if (!badge) {
            // The badge's rules live in nav-tray.css, which is otherwise lazy and
            // would not arrive until the first tray hover, so the count would sit
            // there unstyled until somebody happened to touch the tray. Ask for the
            // sheet here. It is ~30 lines, it is idempotent, and it only ever loads
            // on a page that really has registered tools.
            loadStyle("nav-tray").catch(() => {});
            badge = D.createElement("span");
            badge.className = "axp-traybadge";
            ico.appendChild(badge);
          }
          badge.hidden = !s.calls;
          badge.textContent = String(s.calls);
          // The refusal is the state worth colouring: it is the one moment the
          // person overrode an agent, and it should still be visible afterwards.
          badge.classList.toggle("no", s.refused > 0);
          ico.setAttribute(
            "title",
            s.calls
              ? "Agent activity \u00b7 " + s.calls + " tool call" + (s.calls === 1 ? "" : "s") + " this visit"
              : "Agent activity \u00b7 " + s.registered + " tools an agent can use here",
          );
        }
        m.onActivity(paint);
        return m.boot().then(paint, paint);
      })
      .catch(() => {});
  }
  // The idle timeout is the ceiling on how long a busy page can put this off,
  // and a readiness scanner reads the catalog about 4s after navigation
  // (isitagentready.com, measured 2026-09-11: 4.25s for the whole check), so
  // 4000 here meant a page still working at that mark registered after the
  // scanner had already left. 2000 leaves the fetch and the registrations room
  // inside that window and costs an idle page nothing, since an idle callback
  // fires long before either ceiling.
  if ("requestIdleCallback" in window) requestIdleCallback(bootWebmcp, { timeout: 2000 });
  else setTimeout(bootWebmcp, 1200);

  if (D.readyState === "loading") D.addEventListener("DOMContentLoaded", bootAfterStaticPaint);
  else bootAfterStaticPaint();
  if (D.readyState === "loading") D.addEventListener("DOMContentLoaded", initIslands);
  else initIslands();
})();
