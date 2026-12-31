// quiz.js — the "understanding check" widget for garage + LWE pages.
//
// Shared, deferred, minified at deploy (readable twin at /quiz.src.js).
// The idea is Geoffrey Litt's, from "Understanding is the new bottleneck"
// (geoffreylitt.com, 2026): reading is passive, so a page that wants to be
// understood should end by asking the reader to prove it. Five-ish questions,
// distractors drawn from real misconceptions, feedback on every option. The
// quiz is the exit criteria, never a gate: nothing locks, nothing is stored
// beyond a local best score.
//
// Two skins, chosen by the page's data block:
//   "garage" — an XP GroupBox self-test in #luq. The build renders it to markup
//              (tools/lib/quiz-html.ts) and quiz.css runs it; this script
//              inserts it and holds the one fact CSS can't (cssQuiz below).
//   "lwe"    — the quiz continues the MSN conversation: the buddy asks in
//              .log, your pick posts as a "you" message, the buddy replies
//              with the verdict and the why.
//
// A page opts in with one inline JSON block + this script:
//   <script type="application/json" id="luq-data">{ "skin": "garage",
//     "questions": [ { "q": "…", "options": [
//       { "t": "…", "ok": true,  "why": "reinforce the right model" },
//       { "t": "…",             "why": "name the misconception" } ] } ] }</script>
// That is the AUTHORED form. The build moves the JSON into its own /a/ file
// (a garage quiz as rendered markup) and leaves a data-src, and this script
// fetches the file as the reader nears the end of the page (see start()).
//
// Option order is shuffled deterministically (seeded from the question text),
// so positions are stable across visits and balanced across questions without
// an "the answer is always C" tell. quiz-html.ts runs the same shuffle at
// build. No-ops without a #luq-data block.
(() => {
  var D = document;
  var dataEl = D.getElementById("luq-data");
  if (!dataEl) return;
  // Filled in by start() once the payload is in hand. Every function below runs
  // only after that, so they read these through the closure as before.
  var data, qs;
  // The served reference, or the authored inline JSON (see start()).
  var src = dataEl.getAttribute("data-src");
  var inline = dataEl.textContent || "";
  var storeKey = "luq:" + location.pathname.replace(/\.html$/, "");
  var best = 0;
  try {
    best = parseInt(localStorage.getItem(storeKey) || "0", 10) || 0;
  } catch (e) {
    // Storage throws in private mode and when blocked; the best score starts at 0.
  }

  var CREDIT =
    'understanding check &middot; the idea is <a href="https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck" rel="external">Geoffrey Litt&rsquo;s</a>: ' +
    "reading feels like understanding until someone asks. questions are AI-drafted from this page, misses point back at it.";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] ?? c;
    });
  }

  // deterministic shuffle: seed an LCG from the question text so the option
  // order is stable per question but uncorrelated across questions.
  function seeded(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return () => {
      h = (Math.imul(h, 1103515245) + 12345) & 0x7fffffff;
      return h / 0x80000000;
    };
  }
  function shuffled(q) {
    var rnd = seeded(q.q),
      a = q.options.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rnd() * (i + 1)),
        t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }

  function saveBest(score) {
    if (score > best) {
      best = score;
      try {
        localStorage.setItem(storeKey, String(score));
      } catch (e) {
        // Storage throws in private mode and when full; the best score then lasts this visit only.
      }
    }
  }

  // ── garage, rendered at build: quiz.css runs it from one fact this sets ────
  // Check disables the question's fieldset, which makes the pick final and is
  // what every rule in quiz.css keys off. Once the last one is in, this counts
  // the misses for "nearly clean" and keeps the best score. It finds things by
  // tag and attribute, because the build renames the classes.
  function cssQuiz(mount: HTMLElement, html: string) {
    mount.innerHTML = html;
    var formFound = mount.querySelector("form");
    if (!formFound) throw new Error("quiz: the rendered quiz has no <form>");
    var form = formFound;
    var steps = form.querySelectorAll("fieldset");
    var bestSlot = form.querySelector("output");
    function showBest() {
      if (best && bestSlot) bestSlot.innerHTML = " &middot; best " + best + "/" + steps.length;
    }
    showBest();
    form.addEventListener("click", (e) => {
      var t = e.target;
      var check = t instanceof Element ? t.closest('button[type="button"]') : null;
      var step = check && check.closest("fieldset");
      if (!step || !step.querySelector("input:checked")) return;
      step.disabled = true;
      if (form.querySelectorAll("fieldset:disabled").length < steps.length) return;
      var score = form.querySelectorAll("input[data-ok]:checked").length;
      form.dataset.misses = String(steps.length - score);
      saveBest(score);
      showBest();
    });
    form.addEventListener("reset", () => {
      for (var i = 0; i < steps.length; i++) steps[i].disabled = false;
      delete form.dataset.misses;
    });
  }

  // ── lwe skin: the buddy pops a quiz in the conversation ───────────────────
  function lweSkin() {
    var log = D.querySelector(".log");
    if (!log) return;
    var BOT = (D.querySelector(".msgr-head .who b") || {}).textContent || "quiz";
    var idx = 0,
      score = 0;
    function msg(who, html) {
      var d = D.createElement("div");
      d.className = "msg " + who;
      d.innerHTML =
        '<div class="pic" aria-hidden="true"></div><div style="min-width:0"><div class="who"><b>' +
        esc(who === "you" ? "you" : BOT) +
        "</b><time>now</time></div>" +
        '<div class="bubble">' +
        html +
        "</div></div>";
      log.appendChild(d);
      return d;
    }

    msg(
      "bot",
      "<p>" +
        esc(
          data.intro ||
            "wait, before you close this window: pop quiz. " + qs.length + " questions, no stakes. reading feels like understanding until someone asks.",
        ) +
        (best ? " <em>(your best so far: " + best + "/" + qs.length + ")</em>" : "") +
        "</p>",
    );

    function ask() {
      var q = qs[idx],
        opts = shuffled(q);
      var html = "<p>" + (idx + 1) + "/" + qs.length + " &middot; " + esc(q.q) + '</p><div class="luq-opts">';
      for (var i = 0; i < opts.length; i++) html += '<button type="button" class="luq-opt" data-i="' + i + '">' + esc(opts[i].t) + "</button>";
      html += "</div>";
      var m = msg("bot", html);
      m.querySelector(".luq-opts").addEventListener("click", (e) => {
        var t = e.target;
        var b = t instanceof Element ? t.closest(".luq-opt") : null;
        if (!(b instanceof HTMLButtonElement) || b.disabled) return;
        var pick = opts[+b.dataset.i],
          hit = !!pick.ok;
        if (hit) score++;
        var btns = m.querySelectorAll<HTMLButtonElement>(".luq-opt");
        for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
        b.classList.add("was-pick");
        msg("you", "<p>" + esc(pick.t) + "</p>");
        msg(
          "bot",
          '<p class="luq-verdict"><b class="' +
            (hit ? "hit" : "miss") +
            '">' +
            (hit ? "yes." : "that one is the classic trap.") +
            "</b> " +
            esc(pick.why || "") +
            "</p>",
        );
        idx++;
        if (idx < qs.length) ask();
        else finish();
        // pin the chat to the newest message, same convention as ask.js —
        // only ever on a click, never on the initial page-load render
        var sc = D.querySelector(".window > .content");
        if (sc) sc.scrollTop = sc.scrollHeight;
      });
    }

    function finish() {
      saveBest(score);
      var word =
        score === qs.length
          ? "full marks. you can close the window with a clear conscience."
          : "the ones you missed are pointing at a scroll-up: the demo above answers them better than I just did.";
      msg("bot", "<p><b>" + score + "/" + qs.length + "</b>. " + esc(word) + '</p><p class="luq-credit">' + CREDIT + "</p>");
    }

    ask();
  }

  // The payload and the sheet load together, and only once the reader is near.
  //
  // The SERVED page carries an empty #luq-data whose data-src names
  // /a/quiz-<page>.<hash8>.json (build.ts step 5d), which wins, because a
  // garage quiz renders only from the markup the build made. A page with no
  // data-src (the authored source, in dev) parses the inline JSON, and only the
  // LWE skin runs from it. Either way the quiz renders only when both it and /quiz.css are in:
  // the sheet first so a quiz never paints unstyled, and a failed sheet still
  // renders, since an unstyled quiz that works beats one that never appears. A
  // failed payload renders nothing, which is the no-JS page.
  var started = false;
  function start() {
    if (started) return;
    started = true;
    var payload = src ? fetch(src).then((r) => (r.ok ? r.json() : null)) : Promise.resolve().then(() => JSON.parse(inline));
    var styled = new Promise((done) => {
      // The build rewrites this href to the hashed /a/ sheet.
      var sheet = D.createElement("link");
      sheet.rel = "stylesheet";
      sheet.onload = done;
      sheet.onerror = done;
      sheet.href = "/quiz.css";
      D.head.appendChild(sheet);
    });
    Promise.all([payload, styled]).then(
      (got) => {
        data = got[0];
        // A CSS quiz arrives rendered (tools/lib/quiz-html.ts) and quiz.css runs it.
        var mount = D.getElementById("luq");
        if (data && data.html) {
          if (mount) cssQuiz(mount, data.html);
          return;
        }
        if (!data || data.skin !== "lwe" || !data.questions || !data.questions.length) return;
        qs = data.questions;
        lweSkin();
      },
      () => {},
    );
  }

  // WHEN: once the quiz's position is within about a screen and a half of what
  // the reader can see, so it renders while still off screen. That matters for
  // layout shift as well as bytes: a shift only counts when the content that
  // moves is in the viewport, and rendering ahead of the reader moves nothing
  // they are looking at. A page short enough that the quiz is already that
  // close starts at once, since the first observation reports it intersecting.
  //
  // The sentinel is where the quiz will appear: the garage skin's #luq mount,
  // or the last message in the LWE chat, which the quiz continues.
  var sentinel = D.getElementById("luq") as Element | null;
  if (!sentinel) {
    var log = D.querySelector(".log");
    sentinel = log && (log.lastElementChild || log);
  }
  if (!sentinel || !("IntersectionObserver" in window)) {
    start();
    return;
  }
  // The page never scrolls the viewport: luna.css makes .window > .content (or
  // body, on a windowless page) the scroller, and an implicit-root observer
  // clips the target to that box before rootMargin is applied, so the margin
  // would buy nothing. Observe against that scroller instead, where the margin
  // extends the box the reader actually scrolls. It's found by luna.css's
  // selector rather than by computed overflow, because WebKit runs deferred
  // scripts before a non-blocking stylesheet applies: on a page with no inline
  // script, .window > .content read overflow-y: visible on 10 of 10 loads
  // (Playwright WebKit 27.2, 2026-11-28), so a computed walk fell back to the
  // viewport and the quiz mounted only once the reader reached it. An observer
  // whose root isn't scrolling yet sees all of the root, so the worst case here
  // is a quiz that renders early.
  var root = sentinel.closest(".window > .content") || D.body;
  var io = new IntersectionObserver(
    (entries) => {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) {
          io.disconnect();
          start();
          return;
        }
      }
    },
    { root: root, rootMargin: "150% 0px" },
  );
  // On a long essay the sentinel sits inside a <section class="fold">, which
  // prose.css gives content-visibility: auto. WebKit doesn't lay out a skipped
  // fold's contents, so an observer on the sentinel fired only once the fold
  // itself neared the screen: 0.27 screens ahead on /garage/compression whatever
  // the rootMargin, where Chrome got 1.48 (Playwright WebKit 27.2, 1280x900,
  // 2026-11-28). The fold keeps a box while skipped, so observe that instead;
  // its top edge reaches the margin no later than the sentinel does.
  io.observe(sentinel.closest(".fold") || sentinel);
})();
