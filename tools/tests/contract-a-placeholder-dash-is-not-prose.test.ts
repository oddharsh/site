// pages:check bans the em dash in page prose and lets a dash that stands in
// for a missing value through (tools/lib/prose-dashes.ts). Each case below is
// a shape a real page ships, so the line between the two can't move silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { proseDashes } from "../lib/prose-dashes.ts";

const contexts = (html: string) => proseDashes(html).map((d) => `${d.where} ${d.context}`);

test("a dash between two pieces of prose is caught, in text and in shown attributes", () => {
  assert.deepEqual(contexts("<p>Here's the arithmetic anyway — every hit</p>"), ["text Here's the arithmetic anyway — every hit"]);
  assert.deepEqual(contexts("<p><b>Inbox</b> &mdash; Outlook Express</p>"), ["text Inbox &mdash; Outlook Express"]);
  assert.deepEqual(contexts('<meta name="description" content="dict — a lint">'), ['content="" dict — a lint']);
  assert.deepEqual(contexts('<img alt="a — b" src="x">'), ['alt="" a — b']);
});

test("a dash standing in for a value is not prose", () => {
  // /lwe/mpc: a lone-dash span between inline neighbours
  assert.deepEqual(contexts('<div><b>BGW</b><span class="v">—</span><span>needs 5 of 7</span></div>'), []);
  // /lwe/vigenere: a label, then the empty value
  assert.deepEqual(contexts("<span>χ² vs English: —</span>"), []);
  // /whoareyou: an unknown network and AS
  assert.deepEqual(contexts("<dd>(—, AS—)</dd>"), []);
  // /lens/census: a cell between cells that hold words
  assert.deepEqual(contexts("<tr><td>open</td><td>—</td><td>L2</td></tr>"), []);
});

test("code, scripts and attributes nobody reads are not prose", () => {
  assert.deepEqual(contexts("<pre>a — b</pre><code>c — d</code><script>e = 'f — g'</script>"), []);
  assert.deepEqual(contexts('<div data-note="a — b" content="c — d">x</div>'), []);
});
