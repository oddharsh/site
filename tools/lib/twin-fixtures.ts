// twin-fixtures.ts: the twins twin:bench derives from the pinned fixtures in
// tools/fixtures/twins/. The radio twin (:has()) is pinned; the sibling twin
// (#id:checked ~), the sibling twin in a fieldset and the long tables are
// built from it here, so one edit to a pinned page reaches every variant.

/** A filter group from model.json: its value and the label its button shows. */
export type Group = { k: string; label: string };

/** Replaces exactly one occurrence of `find`, or throws: a fixture that moved should fail loudly. */
function once(html: string, find: string | RegExp, replace: string, what: string): string {
  const pattern = find instanceof RegExp ? find : new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const count = (html.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? []).length;
  if (count !== 1) throw new Error(`${what}: ${count} matches, not 1`);
  return html.replace(pattern, () => replace);
}

/** The rule set a group's rows match: the rows that touch this site carry a class, the rest a data-g. */
const rowSelector = (k: string) => (k === "here" ? ".hf-here" : `[data-g=${k}]`);

/**
 * The sibling twin: the radios move out of their labels to sit before the bar
 * and table, so `#hf-k:checked ~` reaches both without :has(). Each label
 * points at its radio with for=. The CSS is the radio twin's own, rewritten
 * from :has() to the sibling combinator rule by rule.
 */
export function siblingOf(radioHtml: string, groups: Group[]): string {
  const css = radioHtml.match(/<style id="c-css">([\s\S]*?)<\/style>/)?.[1];
  if (css === undefined) throw new Error("radio twin: no c-css");
  const line = (start: string) => {
    const found = css.split("\n").find((l) => l.startsWith(start));
    if (found === undefined) throw new Error(`radio twin css: no rule starting ${start}`);
    return found;
  };
  const block = (l: string) => l.slice(l.lastIndexOf("{"));
  let html = radioHtml;
  let inputs = "";
  for (const g of groups) {
    const label = new RegExp(`<label><input type="radio" name="hf" value="${g.k}"( checked)?>`);
    const checked = html.match(label)?.[1] ?? "";
    inputs += `<input type="radio" name="hf" id="hf-${g.k}" value="${g.k}"${checked}>`;
    html = once(html, label, `<label for="hf-${g.k}">`, `radio for ${g.k}`);
  }
  html = once(html, '<div class="hf-demo">', `<div class="hf-demo">${inputs}`, "demo opening");
  const filtered = groups.filter((g) => g.k !== "all");
  const sibling = [
    line(".hf-filters{"),
    line(".hf-filters legend"),
    ".hf-demo>input{position:absolute;opacity:0;width:1px;height:1px;margin:0}",
    line(".hf-filters label{"),
    `${groups.map((g) => `#hf-${g.k}:focus-visible~.hf-bar label[for=hf-${g.k}]`).join(",")}{outline:auto}`,
    `${groups.map((g) => `#hf-${g.k}:checked~.hf-bar label[for=hf-${g.k}]`).join(",")}${block(line(".hf-filters label:has(:checked)"))}`,
    `${groups.map((g) => `#hf-${g.k}:not(:checked)~.hf-bar [data-f=${g.k}]`).join(",")}{display:none}`,
    `${filtered.map((g) => `#hf-${g.k}:checked~.hf-scroll tbody tr:not(${rowSelector(g.k)})`).join(",")}{display:none}`,
    `${filtered.map((g) => `#hf-${g.k}:checked~.hf-scroll .hf-table tbody tr:nth-child(odd) td`).join(",")}{background:none}`,
    `${filtered.map((g) => `#hf-${g.k}:checked~.hf-scroll .hf-table tbody tr:nth-child(odd of ${rowSelector(g.k)}) td`).join(",")}{background:var(--paper-cool)}`,
  ].join("\n");
  return once(html, /<style id="c-css">[\s\S]*?<\/style>/, `<style id="c-css">${sibling}</style>`, "c-css");
}

/**
 * The sibling twin with its radios back inside a fieldset: the fieldset
 * becomes the whole demo, so `~` still reaches the table and the radios keep
 * the group name a screen reader announces. The filter strip becomes a span.
 */
export function inFieldset(siblingHtml: string): string {
  let html = once(siblingHtml, '<div class="hf-demo">', '<fieldset class="hf-demo"><legend>filter the flags</legend>', "demo opening");
  html = once(html, '<fieldset class="hf-filters"><legend>filter the flags</legend>', '<span class="hf-filters">', "filter strip");
  html = once(html, '</fieldset>\n    <span class="hf-count">', '</span>\n    <span class="hf-count">', "filter strip close");
  // The demo's last </div> before <!--/c--> closes .hf-demo.
  const end = html.lastIndexOf("</div>", html.indexOf("<!--/c-->"));
  if (end < 0) throw new Error("demo close: not found");
  html = `${html.slice(0, end)}</fieldset>${html.slice(end + "</div>".length)}`;
  return once(
    html,
    '<style id="c-css">',
    '<style id="c-css">.hf-demo{padding:0;min-inline-size:0}.hf-demo>legend{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}\n',
    "c-css",
  );
}

/** The radio (or sibling) twin with its table body repeated `times`: 19 rows become 19 x times. */
export function repeatRows(html: string, times: number): string {
  const body = html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1];
  if (body === undefined) throw new Error("no tbody");
  return once(html, `<tbody>${body}</tbody>`, `<tbody>${body.repeat(times)}</tbody>`, "tbody");
}

/** The JS twin building `times` copies of its flag list, so it renders the same rows the HTML twins carry. */
export function repeatJsRows(jsHtml: string, times: number): string {
  if (times === 1) return jsHtml;
  return once(jsHtml, "  var GROUPS = [", `  FLAGS = Array.from({ length: ${times} }, function () { return FLAGS; }).flat();\n  var GROUPS = [`, "GROUPS");
}

/** The page with one more stylesheet at the end of its head. */
export function withRule(html: string, id: string, rule: string): string {
  return once(html, "</head>", `<style id="${id}">${rule}</style></head>`, "head close");
}

/** The tabs JS twin with a 20 ms busy-wait in its click handler: the work control. */
export function slowed(tabsJs: string, ms: number): string {
  const anchor = 'btn.addEventListener("click",function(){';
  return once(tabsJs, anchor, `${anchor}var t0=performance.now();while(performance.now()-t0<${ms});`, "click handler");
}

/**
 * A radio twin with a busy-wait on each change: the control for a probe that
 * must stop after the radio flips. A label checks its radio only after its
 * own click has dispatched, so a probe that stops on the label's click misses
 * this wait and the restyle that follows it.
 */
export function slowedChange(radioHtml: string, ms: number): string {
  const wait = `<script>document.addEventListener("change",function(){var t0=performance.now();while(performance.now()-t0<${ms});},true)</script>`;
  return once(radioHtml, "</body>", `${wait}</body>`, "body close");
}

/** content-visibility on every row, with a stand-in height so skipped rows keep their place. */
export const SKIP_ROWS = ".hf-table tbody tr{content-visibility:auto;contain-intrinsic-size:auto 40px}";
/** Rows as grids with fixed columns: a row sizes itself, so a skipped row never feeds a shared column width. */
export const GRID_ROWS =
  ".hf-table,.hf-table thead,.hf-table tbody{display:block}.hf-table tr{display:grid;grid-template-columns:24% 14% 10% 1fr}.hf-table th,.hf-table td{display:block}";
