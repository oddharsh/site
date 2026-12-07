// ── the CSS quiz: what quiz-html.ts renders is what quiz.css selects ────────
//
// quiz.css reveals option N's explanation with `.luq-opt:nth-child(N)` paired
// to `.luq-why:nth-child(N)`, marks the right answer by `.luq-ok`, and counts
// the score from it. So the renderer must put the explanations in the options'
// order, put the served class on the right option only, and refuse a question
// longer than the rules quiz.css carries.
import { readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { CSS_QUIZ_OPTIONS_MAX, renderQuizHtml } from "../lib/quiz-html.ts";

const ROOT = new URL("../../", import.meta.url);
const served = (name: string) => (name === "luq-ok" ? "K" : name);

test("a question renders its options and their explanations in one order", () => {
  const html = renderQuizHtml(
    {
      title: "T",
      intro: "",
      questions: [
        {
          q: "a<b?",
          options: [
            { t: "no", why: "w1" },
            { t: "yes", ok: true, why: "w2" },
          ],
        },
      ],
    },
    served,
  );
  assert.ok(
    html.includes(
      '<fieldset class="luq-step"><legend class="luq-q">1 of 1 &middot; a&lt;b?</legend><div class="luq-opts">' +
        '<label class="luq-opt"><input type="radio" name="luq-q0"><span>no</span></label>' +
        '<label class="luq-opt K"><input type="radio" name="luq-q0" data-ok><span>yes</span></label></div>' +
        '<div class="luq-fb" aria-live="polite"><p class="luq-why miss"><b>Close, and the miss is the useful part.</b>w1</p>' +
        '<p class="luq-why hit"><b>Right.</b>w2</p></div>' +
        '<div class="luq-row"><button type="button" class="xp-button luq-check">Check</button></div></fieldset>',
    ),
  );
  // An empty intro drops the lead paragraph; a missing one gets the default.
  assert.doesNotMatch(html, /luq-lead/);
  assert.match(renderQuizHtml({ questions: [{ q: "q", options: [{ t: "a", ok: true }] }] }, served), /luq-lead">If the page did its job/);
  assert.match(html, /<button type="reset" class="xp-button luq-again">Retake<\/button>/);
});

test("quiz.css carries a reveal rule for every option position the renderer allows", () => {
  const css = readFileSync(new URL("src/styles/quiz.css", ROOT), "utf8");
  for (let n = 1; n <= CSS_QUIZ_OPTIONS_MAX; n++)
    assert.ok(css.includes(`.luq-opt:nth-child(${n}) :checked) .luq-why:nth-child(${n})`), `no reveal rule for option ${n}`);
  assert.equal(css.includes(`.luq-opt:nth-child(${CSS_QUIZ_OPTIONS_MAX + 1})`), false);
  const options = Array.from({ length: CSS_QUIZ_OPTIONS_MAX + 1 }, (_, i) => ({ t: `o${i}`, ok: i === 0 }));
  assert.throws(() => renderQuizHtml({ questions: [{ q: "long", options }] }, served), /7 options; quiz.css reveals at most 6/);
  assert.doesNotThrow(() => renderQuizHtml({ questions: [{ q: "full", options: options.slice(0, CSS_QUIZ_OPTIONS_MAX) }] }, served));
});
