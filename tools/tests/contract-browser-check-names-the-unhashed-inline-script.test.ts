// browser:check's CSP line (issue 1814): on a csp failure it hashes each inline
// script in the body that came back and says whether the policy that came with
// it names that hash. These pin that reading against hand-computed digests.
import { assert, test } from "./contract-shared.ts";
import { inlineScriptsAgainstPolicy } from "../lib/browser-readings.ts";

const A = "sha256-qVpDBgj7bpq5hMAcGp3AOc79J3Y1Z4HvySTwKrWDoy4="; // a()
const B = "sha256-cf242PFc/kb7xD0Qzhsmd9vvRkc+cWFmbi+k+YvtdKc="; // b()
const POLICY = `default-src 'self'; script-src 'self' '${A}'; object-src 'none'`;

test("browser:check: a hashed inline script reads listed, and an unhashed one MISSING", () => {
  assert.deepEqual(inlineScriptsAgainstPolicy(POLICY, "<script>a()</script><p>x</p><script>b()</script>"), [`${A} listed`, `${B} MISSING`]);
});

test("browser:check: data blocks and external scripts are not inline scripts to hash", () => {
  const html =
    '<script type=application/ld+json>{"@type":"Person"}</script><script type="application/json">b()</script><script defer src=/a/nav.js></script><script>a()</script>';
  assert.deepEqual(inlineScriptsAgainstPolicy(POLICY, html), [`${A} listed`]);
});

test("browser:check: a hash outside script-src lists nothing, and no policy lists nothing", () => {
  assert.deepEqual(inlineScriptsAgainstPolicy(`script-src 'self'; style-src '${A}'`, "<script>a()</script>"), [`${A} MISSING`]);
  assert.deepEqual(inlineScriptsAgainstPolicy("", "<script>a()</script>"), [`${A} MISSING`]);
  assert.deepEqual(inlineScriptsAgainstPolicy(POLICY, "<p>no scripts</p>"), []);
});
