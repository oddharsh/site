// The garage understanding check, rendered to markup at build so the page's
// CSS can run most of it.
//
// Prototype (2026-11-28), opted in per page by CSS_QUIZ_PAGES. quiz.js still
// owns WHEN the quiz arrives (it fetches /a/quiz-<page>.<hash8>.json as the
// reader nears the end) and the LWE skin. What moves here is the rendering and
// the interaction: each question is a fieldset of radios, and quiz.css reveals
// the picked option's explanation, marks the right one, opens the next question
// and counts the score with a CSS counter. Retake is the form's own reset.
//
// quiz.js keeps the one fact a selector can't hold, that a pick is final: Check
// disables the question's fieldset, and every rule in quiz.css keys off
// `.luq-step:disabled`. Holding that fact, it also keeps the best score and
// says "nearly clean" for exactly one miss. The right radio carries data-ok,
// so the script counts the score without reading a class the build renames.

// The pages that ship the CSS quiz instead of quiz.js's garage skin.
export const CSS_QUIZ_PAGES: ReadonlySet<string> = new Set(["garage/scroll.html"]);

// quiz.css reveals the explanation for option N with one rule per position, so
// a question may carry at most this many options.
export const CSS_QUIZ_OPTIONS_MAX = 6;

type Option = { t: string; ok?: boolean; why?: string };
type Question = { q: string; options: Option[] };
export type QuizData = { skin?: string; title?: string; intro?: string; questions: Question[] };

const CREDIT =
  'understanding check &middot; the idea is <a href="https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck" rel="external">Geoffrey Litt&rsquo;s</a>: ' +
  "reading feels like understanding until someone asks. questions are AI-drafted from this page, misses point back at it.";

const esc = (s: string | undefined): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// The same seeded shuffle quiz.ts runs in the browser, so an option sits where
// it sat in the script version.
function shuffled(q: Question): Option[] {
  let h = 2166136261;
  for (let i = 0; i < q.q.length; i++) {
    h ^= q.q.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const rnd = () => {
    h = (Math.imul(h, 1103515245) + 12345) & 0x7fffffff;
    return h / 0x80000000;
  };
  const a = q.options.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// `cls` maps an authored class name to the served one (build.ts servedClass),
// because the fragment is rendered after step 5c renamed classes.
export function renderQuizHtml(data: QuizData, cls: (name: string) => string): string {
  const c = (...names: string[]) => names.map(cls).join(" ");
  const qs = data.questions;
  const steps = qs.map((q, n) => {
    if (q.options.length > CSS_QUIZ_OPTIONS_MAX)
      throw new Error(`quiz-html: "${q.q}" has ${q.options.length} options; quiz.css reveals at most ${CSS_QUIZ_OPTIONS_MAX}`);
    const opts = shuffled(q);
    const labels = opts
      .map(
        (o) =>
          `<label class="${o.ok ? c("luq-opt", "luq-ok") : c("luq-opt")}"><input type="radio" name="luq-q${n}"${o.ok ? " data-ok" : ""}><span>${esc(o.t)}</span></label>`,
      )
      .join("");
    const whys = opts
      .map((o) => `<p class="${c("luq-why", o.ok ? "hit" : "miss")}"><b>${o.ok ? "Right." : "Close, and the miss is the useful part."}</b>${esc(o.why)}</p>`)
      .join("");
    return (
      `<fieldset class="${c("luq-step")}"><legend class="${c("luq-q")}">${n + 1} of ${qs.length} &middot; ${esc(q.q)}</legend>` +
      `<div class="${c("luq-opts")}">${labels}</div><div class="${c("luq-fb")}" aria-live="polite">${whys}</div>` +
      `<div class="${c("luq-row")}"><button type="button" class="${c("xp-button", "luq-check")}">Check</button></div></fieldset>`
    );
  });
  const lead =
    data.intro === ""
      ? ""
      : `<p class="${c("luq-q", "luq-lead")}">${esc(data.intro || "If the page did its job, this is quick. If it didn't, the misses will say which section to reopen.")}</p>`;
  const end =
    `<div class="${c("luq-end")}"><p class="${c("luq-score")}"><b>/${qs.length}</b> &middot; ` +
    `<span class="${c("luq-clean")}">Clean pass. The page can close.</span>` +
    `<span class="${c("luq-nearly")}">Nearly clean. One section wants a second read.</span>` +
    `<span class="${c("luq-misses")}">The misses above are the map: reopen those sections, the demos do not mind being re-run.</span></p>` +
    `<div class="${c("luq-row")}"><button type="reset" class="${c("xp-button", "luq-again")}">Retake</button></div>` +
    `<p class="${c("luq-credit")}">${CREDIT}</p></div>`;
  return (
    `<form class="${c("luq-css")}"><div class="${c("luq-cap")}"><span aria-hidden="true">&#9997;</span>${esc(data.title || "Before you close the hood")}` +
    `<span class="${c("n")}">${qs.length} questions<output></output></span></div><div class="${c("luq-bd")}">${lead}${steps.join("")}${end}</div></form>`
  );
}
