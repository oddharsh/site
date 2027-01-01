// photos-view.js — the /photos View menu: Filmstrip, Thumbnails, Details.
//
// photos.ts renders the contact sheet, the menu bar and the menu itself. This
// script wires the menu and builds the two other views over the same tiles, so
// the sheet stays the page: a visitor without JavaScript gets every photo and
// every original, and nothing here replaces a tile's link.
//
// The menu is a popover="auto" opened by its button's popovertarget, so light
// dismiss, Esc and a second press on View closing it are all the platform's.
// The keyboard model is ours, as in notepad.js: arrow keys, Home/End and
// typeahead inside the menu, and focus back on View before the menu hides
// (hoist.js's focusin listener says why the order matters).
//
// The views fetch what they show on first use and never before: manifest.json
// for each photo's size, exif.json for the camera fields, and
// /images/meta/<stem>.json for one photo's histogram. The one thing fetched
// early is the photo either side of the filmstrip's frame (loadAhead). exif.json
// and the meta files are immutable and keyed by the same ?mv= as tooltip.ts, so
// a visitor who hovered photos on the homepage already has them cached.
//
// Switching views is not remembered across visits. Explorer kept each folder's
// view, but restoring it here would swap the sheet for a table after first
// paint, a layout shift on every visit by someone who once chose Details.
(() => {
  var D = document;
  var mainFound = D.getElementById("main");
  var barFound = D.querySelector<HTMLElement>(".ph-menubar");
  var sheetFound = D.querySelector<HTMLElement>(".sheet");
  if (!mainFound || !barFound || !sheetFound || !("showPopover" in HTMLElement.prototype)) return;
  // Bound after the check so the hoisted functions below see them as present.
  var main = mainFound,
    bar = barFound,
    sheet = sheetFound;
  var btnFound = D.getElementById("ph-view");
  var dropFound = D.getElementById("ph-views");
  if (!(btnFound instanceof HTMLButtonElement) || !dropFound) throw new Error("photos-view: the page has no #ph-view button or #ph-views menu");
  var btn = btnFound;
  var drop = dropFound;
  var items = Array.from(drop.querySelectorAll<HTMLButtonElement>("[data-view]"));

  // Must match tooltip.ts's META_V, since the URL is the cache key both share.
  // contract-the-photos-view-menu fails when the two disagree.
  var META_V = "mv=8";

  type Exif = { cm?: string; ln?: string; ap?: string; sp?: string; is?: number; fl?: string; dt?: string; w?: number; h?: number };
  type Hist = { l: number[]; r?: number[]; g?: number[]; b?: number[] };
  type Photo = { stem: string; link: HTMLAnchorElement; tile: HTMLElement; alt: string; jpg: string; avif: string };

  var photos: Photo[] = [].slice.call(sheet.querySelectorAll(".ph")).map((tile: HTMLElement) => {
    var link = tile.querySelector<HTMLAnchorElement>(".ph-open");
    var img = tile.querySelector("img");
    var name = tile.querySelector(".ph-name");
    if (!link || !img || !name) throw new Error("photos-view: a .ph tile is missing its link, img or name");
    return {
      stem: name.textContent || "",
      link: link,
      tile: tile,
      alt: img.alt,
      // The tile's own 600px tier, so the frame needs no manifest.json to name it.
      // The first tile's srcset stops at 400px, so photos.ts gives it an attribute.
      avif: img.dataset.photoAvif || (/(\S+) 600w/.exec(img.srcset || img.dataset.srcset || "") || [])[1] || "",
      jpg: img.dataset.photoJpg || img.getAttribute("src") || img.dataset.src || "",
    };
  });

  function esc(s: string | number | null | undefined) {
    return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
  }
  function getJson(url: string) {
    return fetch(url).then((r) => {
      if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) throw new Error(url + ": " + r.status);
      return r.json();
    });
  }

  // ── data, fetched once on the first switch away from Thumbnails ────────────
  var exif: Record<string, Exif> = {};
  var tiers: Record<string, { size?: number }> = {};
  // Each file fills its own columns, so one failing leaves the other's shown.
  // A failed file leaves its fields blank, and the next switch retries it.
  var manifest: Promise<void> | null = null;
  var camera: Promise<void> | null = null;
  function loadData() {
    manifest =
      manifest ||
      getJson("/images/manifest.json")
        .then((m) => {
          for (var p of m.photos || []) tiers[p.stem] = { size: p.size };
        })
        .catch(() => {
          manifest = null;
        });
    camera =
      camera ||
      getJson("/images/exif.json?" + META_V)
        .then((all) => {
          exif = all || {};
        })
        .catch(() => {
          camera = null;
        });
    return Promise.all([manifest, camera]);
  }

  // ── formatting: XP's Details columns, with a null field left blank ─────────
  // EXIF dates are "2026:03:08 09:33:02"; XP printed "3/8/2026 9:33 AM".
  function fmtDate(dt?: string) {
    var m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d)/.exec(dt || "");
    if (!m) return "";
    var h = +m[4];
    return +m[2] + "/" + +m[3] + "/" + m[1] + " " + (h % 12 || 12) + ":" + m[5] + (h < 12 ? " AM" : " PM");
  }
  // XP's Size column: whole KB, rounded up, with a thousands separator.
  function fmtSize(bytes?: number) {
    return bytes ? String(Math.ceil(bytes / 1024)).replace(/\B(?=(\d{3})+$)/g, ",") + " KB" : "";
  }
  function fmtDims(e?: Exif) {
    return e && e.w && e.h ? e.w + " x " + e.h : "";
  }
  // "1/60" sorts as 1/60 of a second, "f/2.8" as 2.8, "53 mm" as 53.
  function num(v?: string | number) {
    if (v == null) return null;
    var m = /(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?/.exec(String(v).replace(/^f\//, ""));
    return m ? (m[2] ? +m[1] / +m[2] : +m[1]) : null;
  }

  type Column = { label: string; cell: (p: Photo) => string; key: (p: Photo) => string | number | null; num?: true };
  var COLUMNS: Column[] = [
    { label: "Name", cell: (p) => '<a href="' + esc(p.link.getAttribute("href")) + '">' + esc(p.stem) + "</a>", key: (p) => p.stem },
    { label: "Size", cell: (p) => fmtSize((tiers[p.stem] || {}).size), key: (p) => (tiers[p.stem] || {}).size || null, num: true },
    { label: "Date Picture Taken", cell: (p) => fmtDate((exif[p.stem] || {}).dt), key: (p) => (exif[p.stem] || {}).dt || null },
    { label: "Dimensions", cell: (p) => fmtDims(exif[p.stem]), key: (p) => ((e) => (e && e.w && e.h ? e.w * e.h : null))(exif[p.stem]) },
    { label: "Camera Model", cell: (p) => esc((exif[p.stem] || {}).cm), key: (p) => (exif[p.stem] || {}).cm || null },
    { label: "Lens", cell: (p) => esc((exif[p.stem] || {}).ln), key: (p) => (exif[p.stem] || {}).ln || null },
    { label: "F-Number", cell: (p) => esc((exif[p.stem] || {}).ap), key: (p) => num((exif[p.stem] || {}).ap) },
    { label: "Exposure Time", cell: (p) => esc((exif[p.stem] || {}).sp), key: (p) => num((exif[p.stem] || {}).sp) },
    { label: "ISO Speed", cell: (p) => esc((exif[p.stem] || {}).is), key: (p) => num((exif[p.stem] || {}).is) },
    { label: "Focal Length", cell: (p) => esc((exif[p.stem] || {}).fl), key: (p) => num((exif[p.stem] || {}).fl) },
  ];

  // ── Details: a sortable table over the same photos ────────────────────────
  var list: HTMLElement | null = null;
  var sortBy = 0,
    sortDir = 1;
  // Photo indexes in the current sort. Blank fields sort last in both
  // directions, the way Explorer kept them.
  function ordered() {
    var col = COLUMNS[sortBy];
    return photos
      .map((p, n) => n)
      .sort((a, b) => {
        var x = col.key(photos[a]),
          y = col.key(photos[b]);
        if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
        return (x < y ? -1 : x > y ? 1 : 0) * sortDir;
      });
  }
  // The full render: first show, and again when the EXIF data arrives and
  // every cell's content changes. A sort goes through sortList instead.
  function drawList() {
    var head = COLUMNS.map((c, i) => {
      var sort = i === sortBy ? ' aria-sort="' + (sortDir > 0 ? "ascending" : "descending") + '"' : "";
      // The arrow is decoration: aria-sort already says the direction, and as
      // text in the button it read as "Name up-pointing small triangle".
      // CSS content alt text ("▴" / "") would hide it too, but isn't Baseline
      // widely available, and an engine without it drops the arrow entirely.
      var arrow = i === sortBy ? '<span aria-hidden="true">' + (sortDir > 0 ? " ▴" : " ▾") + "</span>" : "";
      return "<th" + (c.num ? ' class="num"' : "") + sort + '><button type="button" data-col="' + i + '">' + c.label + arrow + "</button></th>";
    }).join("");
    var body = ordered()
      .map(
        (n) =>
          '<tr data-n="' +
          n +
          '">' +
          COLUMNS.map((c, i) => {
            var cls = (c.num ? "num" : "") + (i === sortBy ? " sorted" : "");
            return "<td" + (cls ? ' class="' + cls.trim() + '"' : "") + ">" + c.cell(photos[n]) + "</td>";
          }).join("") +
          "</tr>",
      )
      .join("");
    // The caption is the table's accessible name, hidden visually: the window's
    // title bar already says what this is to a sighted reader.
    if (!list) throw new Error("photos-view: drawList ran before showList built the list");
    list.innerHTML = "<table><caption>Photos</caption><thead><tr>" + head + "</tr></thead><tbody>" + body + "</tbody></table>";
  }
  // A sort moves the rows that exist and repaints the header in place, so the
  // header button keeps focus and nothing inside a row is rebuilt (Modern Web
  // Guidance, sortable-table, 2026-11-20: "Move the existing <tr> elements").
  // moveBefore keeps a moved node's state; append is the fallback that moves
  // it too, in engines without it.
  function sortList() {
    var table = list && list.querySelector("table");
    if (!table || !table.tHead) throw new Error("sortList ran before drawList built the Details table");
    [].forEach.call(table.tHead.rows[0].cells, (th: HTMLTableCellElement, i: number) => {
      var on = i === sortBy;
      if (on) th.setAttribute("aria-sort", sortDir > 0 ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
      var button = th.querySelector("button");
      if (!button) throw new Error("Details column " + i + " has no sort button");
      var arrow = button.querySelector("span");
      if (arrow) arrow.remove();
      if (on) button.insertAdjacentHTML("beforeend", '<span aria-hidden="true">' + (sortDir > 0 ? " ▴" : " ▾") + "</span>");
    });
    var body = table.tBodies[0];
    var rowOf = new Map<number, HTMLTableRowElement>();
    [].forEach.call(body.rows, (tr: HTMLTableRowElement) => {
      rowOf.set(Number(tr.dataset.n), tr);
      [].forEach.call(tr.cells, (td: HTMLTableCellElement, i: number) => td.classList.toggle("sorted", i === sortBy));
    });
    // moveBefore is newer than the DOM lib this repo types against.
    var mover = body as HTMLTableSectionElement & { moveBefore?: (node: Node, child: Node | null) => void };
    var move = mover.moveBefore ? (tr: Node) => mover.moveBefore(tr, null) : (tr: Node) => body.append(tr);
    for (var n of ordered()) {
      var tr = rowOf.get(n);
      if (!tr) throw new Error("Details table has no row for photo " + n);
      move(tr);
    }
  }
  function showList() {
    if (!list) {
      // One message per sort, from a region that exists before the first one and
      // sits outside the table, since drawList replaces the table's contents
      // (Modern Web Guidance, sortable-table, 2026-11-20).
      var status = D.createElement("span");
      status.setAttribute("role", "status");
      Object.assign(status.style, { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
      list = D.createElement("div");
      list.className = "ph-list";
      list.addEventListener("click", (e) => {
        var t = e.target;
        var head = t instanceof Element ? t.closest<HTMLElement>("[data-col]") : null;
        if (!head) return;
        var i = Number(head.dataset.col);
        sortDir = i === sortBy ? -sortDir : 1;
        sortBy = i;
        sortList();
        status.textContent = "Sorted by " + COLUMNS[i].label + ", " + (sortDir > 0 ? "ascending" : "descending") + ", " + photos.length + " rows";
      });
      sheet.before(list, status);
    }
    list.hidden = false;
    drawList();
    var pending = loadData();
    list.setAttribute("aria-busy", "true");
    var shownList = list;
    // loadData never rejects: each file catches its own failure.
    void pending.then(() => {
      shownList.removeAttribute("aria-busy");
      if (view === "details") drawList();
    });
  }

  // ── Filmstrip: one large frame over the sheet laid out as a strip ─────────
  var film: HTMLElement | null = null;
  var current = 0;
  var hist: Record<string, Hist | null> = {};
  var shown = "";
  function histSvg(h: Hist | null) {
    if (!h || !Array.isArray(h.l) || !h.l.length) return "";
    var n = h.l.length;
    var pts = (a: number[]) => a.map((v, i) => i + "," + (32 - (Math.max(0, Math.min(100, v)) * 30) / 100).toFixed(1)).join(" ");
    var line = (k: "r" | "g" | "b") => (Array.isArray(h[k]) ? '<polyline class="' + k + '" points="' + pts(h[k]) + '"/>' : "");
    return (
      '<svg class="ph-hist" viewBox="0 0 ' +
      (n - 1) +
      ' 32" preserveAspectRatio="none" role="img" aria-label="Histogram">' +
      '<polygon class="luma" points="0,32 ' +
      pts(h.l) +
      " " +
      (n - 1) +
      ',32"/>' +
      line("r") +
      line("g") +
      line("b") +
      "</svg>"
    );
  }
  // One markup for the frame and for the neighbors loaded ahead of it, so the
  // browser picks the same URL and format for both and downloads it once.
  function pictureOf(p: Photo, priority: string) {
    return (
      "<picture>" +
      (p.avif ? '<source type="image/avif" srcset="' + esc(p.avif) + '">' : "") +
      "<img" +
      priority +
      ' src="' +
      esc(p.jpg) +
      '" alt="' +
      esc(p.alt) +
      '" width="600" height="600" decoding="async"></picture>'
    );
  }
  // The photos either side, loading outside the document.
  var ahead = D.createElement("div");
  // Stops the ones the frame no longer needs, by taking their URLs. Left
  // running, they held up a photo picked elsewhere in the strip by 132 ms on
  // slow 4G, against 16 ms this way (medians of 12 pairs, Chrome, 2026-12-26).
  // The frame's own photo stays: it joins the download already running.
  function dropAhead() {
    for (var picture of ahead.children) {
      var img = picture.lastElementChild;
      if (!img || img.getAttribute("src") === photos[current].jpg) continue;
      for (var el of picture.children) el.removeAttribute(el === img ? "src" : "srcset");
    }
  }
  // Runs when the frame's own photo has loaded, so the neighbors never compete
  // with it.
  function loadAhead() {
    var connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (view !== "filmstrip" || (connection && connection.saveData)) return;
    ahead.innerHTML = [photos[current + 1], photos[current - 1]]
      .filter(Boolean)
      .map((p) => pictureOf(p, ' fetchpriority="low"'))
      .join("");
  }
  function drawFrame() {
    var p = photos[current];
    var e = exif[p.stem] || {};
    var t = tiers[p.stem] || {};
    var exposure = [e.ap, e.sp && e.sp + " s", e.is && "ISO " + e.is, e.fl].filter(Boolean).join(", ");
    var facts: [string, string][] = [
      ["Taken", fmtDate(e.dt)],
      ["Camera", e.cm || ""],
      ["Lens", e.ln || ""],
      ["Exposure", exposure],
      ["Dimensions", fmtDims(e)],
      ["Size", fmtSize(t.size)],
    ];
    // The picture is rebuilt only when it would change: a histogram landing
    // redraws the facts, and a new <img> then would blank the frame to repaint
    // the same photo.
    if (!film) throw new Error("drawFrame ran before showFilm built the filmstrip");
    var frame = film.querySelector<HTMLElement>(".ph-frame");
    var info = film.querySelector<HTMLElement>(".ph-info");
    var prev = film.querySelector<HTMLButtonElement>("[data-step='-1']");
    var next = film.querySelector<HTMLButtonElement>("[data-step='1']");
    if (!frame || !info || !prev || !next) throw new Error("photos-view: the filmstrip is missing its frame, info or step buttons");
    var picture = '<a href="' + esc(p.link.getAttribute("href")) + '">' + pictureOf(p, "") + "</a>";
    if (shown !== picture) {
      frame.innerHTML = shown = picture;
      dropAhead();
    }
    info.innerHTML =
      "<h2>" +
      esc(p.stem) +
      "</h2><dl>" +
      facts
        .filter((f) => f[1])
        .map((f) => "<dt>" + f[0] + "</dt><dd>" + esc(f[1]) + "</dd>")
        .join("") +
      "</dl>" +
      histSvg(hist[p.stem] || null);
    prev.disabled = current === 0;
    next.disabled = current === photos.length - 1;
    if (!(p.stem in hist)) {
      var stem = p.stem;
      hist[stem] = null;
      getJson("/images/meta/" + encodeURIComponent(stem) + ".json?" + META_V)
        .then((m) => {
          hist[stem] = (m && m.hi) || null;
          if (view === "filmstrip" && photos[current].stem === stem) drawFrame();
        })
        .catch(() => {
          delete hist[stem];
        });
    }
  }
  function select(i: number, focus?: boolean) {
    current = Math.max(0, Math.min(photos.length - 1, i));
    photos.forEach((p, j) => {
      if (j === current) p.link.setAttribute("aria-current", "true");
      else p.link.removeAttribute("aria-current");
    });
    var link = photos[current].link;
    hydrate(link);
    if (focus) link.focus({ preventScroll: true });
    // Scroll the strip alone: scrollIntoView would also scroll the page to the
    // strip, under the frame, on every step.
    var r = photos[current].tile.getBoundingClientRect(),
      s = sheet.getBoundingClientRect();
    if (r.left < s.left) sheet.scrollLeft -= s.left - r.left + 8;
    else if (r.right > s.right) sheet.scrollLeft += r.right - s.right + 8;
    drawFrame();
  }
  // The tiles past the first twelve name their URLs in data-srcset and data-src
  // until photos.ts's GALLERY_DEFER sees them near the screen. That observer
  // watches the page scroller, which a sideways strip never moves, so this one
  // watches the strip and fills tiles a strip's width ahead.
  function hydrate(scope: Element) {
    for (var s of scope.querySelectorAll<HTMLImageElement>("img[data-srcset]")) if (!s.srcset && s.dataset.photoJpg) s.srcset = s.dataset.srcset ?? "";
    var img = scope.querySelector<HTMLImageElement>("img[data-src]");
    if (img && !img.getAttribute("src")) img.src = img.dataset.src ?? "";
  }
  var strip: IntersectionObserver | null = null;
  function showFilm() {
    if (!film) {
      film = D.createElement("div");
      film.className = "ph-film";
      film.innerHTML =
        '<div><figure class="ph-frame"></figure><div class="ph-steps">' +
        '<button type="button" class="xp-button" data-step="-1" aria-label="Previous picture">&#9668; Previous</button>' +
        '<button type="button" class="xp-button" data-step="1" aria-label="Next picture">Next &#9658;</button>' +
        '</div></div><div class="ph-info" aria-live="polite"></div>';
      film.addEventListener("click", (e) => {
        var t = e.target;
        var step = t instanceof Element ? t.closest<HTMLElement>("[data-step]") : null;
        if (step) select(current + Number(step.dataset.step));
      });
      // A load event doesn't bubble, so the film catches the frame's on the way down.
      film.addEventListener("load", loadAhead, true);
      sheet.before(film);
    }
    film.hidden = false;
    strip =
      strip ||
      new IntersectionObserver(
        (es) => {
          for (var e of es) if (e.isIntersecting) hydrate(e.target);
        },
        { root: sheet, rootMargin: "0px 100%" },
      );
    for (var p of photos) strip.observe(p.tile);
    select(current);
    void loadData().then(() => {
      if (view === "filmstrip") drawFrame();
    });
  }

  // In the filmstrip a tile selects its photo rather than opening it; the
  // frame above is the link to the original. A modified click still opens.
  sheet.addEventListener("click", (e) => {
    if (view !== "filmstrip" || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
    var t = e.target;
    var link = t instanceof Element ? t.closest(".ph-open") : null;
    var i = photos.findIndex((p) => p.link === link);
    if (i < 0) return;
    e.preventDefault();
    select(i, true);
  });
  main.addEventListener("keydown", (e) => {
    if (view !== "filmstrip" || e.altKey || e.ctrlKey || e.metaKey) return;
    var t = e.target;
    if (!(t instanceof Node)) return;
    if (!sheet.contains(t) && !(film && film.contains(t))) return;
    var to = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: photos.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    select(to, sheet.contains(t));
  });

  // ── switching ──────────────────────────────────────────────────────────────
  var view = "thumbnails";
  function setView(next: string) {
    if (next === view) return;
    view = next;
    main.dataset.view = next;
    items.forEach((item) => item.setAttribute("aria-checked", String(item.dataset.view === next)));
    if (film) film.hidden = next !== "filmstrip";
    if (list) list.hidden = next !== "details";
    if (next !== "filmstrip") {
      if (strip) strip.disconnect();
      photos[current].link.removeAttribute("aria-current");
    }
    if (next === "filmstrip") showFilm();
    else if (next === "details") showList();
  }

  // ── the menu ───────────────────────────────────────────────────────────────
  function focusItem(atEnd: boolean) {
    items[atEnd ? items.length - 1 : items.findIndex((item) => item.getAttribute("aria-checked") === "true")].focus();
  }
  function close() {
    btn.focus();
    if (drop.matches(":popover-open")) drop.hidePopover();
  }
  drop.addEventListener("beforetoggle", (e) => {
    var open = e.newState === "open";
    btn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    var r = btn.getBoundingClientRect();
    drop.style.left = r.left + "px";
    drop.style.top = r.bottom + "px";
  });
  // A click, Enter or Space on View opens the menu through popovertarget, and
  // focus follows once it is shown. Toggle events coalesce when keys come
  // fast, so the arrow keys below focus directly rather than through this.
  drop.addEventListener("toggle", (e) => {
    if (e.newState === "open" && !drop.contains(D.activeElement)) focusItem(false);
  });
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (!drop.matches(":popover-open")) drop.showPopover();
    focusItem(e.key === "ArrowUp");
  });
  // Focus moving out of the menu bar (Tab from View) closes the menu; light
  // dismiss covers a click elsewhere. A null relatedTarget is skipped because
  // Safari focuses nothing when a button is pressed, and closing then would
  // drop the click on the item being pressed.
  bar.addEventListener("focusout", (e) => {
    var to = e.relatedTarget;
    if (to instanceof Node && !bar.contains(to) && drop.matches(":popover-open")) drop.hidePopover();
  });
  drop.addEventListener("keydown", (e) => {
    var active = D.activeElement;
    var at = active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
    var key = e.key,
      to = -1;
    if (key === "Escape" || key === "Tab") {
      // Focus goes back to View before the menu hides. Tab then carries on
      // from View, out of the menu bar, as in any menu bar.
      if (key === "Escape") e.preventDefault();
      close();
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") to = (at + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    else if (key === "Home" || key === "End") to = key === "Home" ? 0 : items.length - 1;
    else if (key.length === 1 && key !== " ") {
      for (var k = 1; k <= items.length; k++) {
        var j = (at + k) % items.length;
        if ((items[j].textContent || "").toLowerCase().startsWith(key.toLowerCase())) {
          to = j;
          break;
        }
      }
    }
    if (to < 0) return;
    e.preventDefault();
    items[to].focus();
  });
  for (var item of items) {
    item.addEventListener("click", (e) => {
      var target = e.currentTarget;
      var picked = target instanceof HTMLElement ? (target.dataset.view ?? "") : "";
      close();
      setView(picked);
    });
  }
  bar.classList.add("on");
})();
