// ── the unique-local check reads IPv6 literals, never names ─────────────────
// privateHostBlocked refused fc00::/7 by testing whether the host string starts
// with "fc" or "fd", which also matched names. Until 2026-12-01 /lens, the
// webmention verifier and the serendipity cover proxy refused fdic.gov and
// fcbarcelona.com as "localhost / private / link-local". The check dates to the
// first /lens work (24e45c93, 2026-06-30).
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { rng } from "../../../../tools/lib/sim-world.ts";
import { validateLensTarget } from "../public-fetch.ts";

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

test("a name starting fc or fd is public, and an fc00::/7 address is not", () => {
  const seed = 0xfc00;
  const r = rng(seed);
  for (let n = 0; n < 2000; n++) {
    let label = r.pick(["fc", "fd", "FC", "Fd"]);
    for (let k = r.int(0, 8); k > 0; k--) label += LETTERS[r.int(0, LETTERS.length - 1)];
    const name = `https://${label}${r.pick([".com", ".gov", ".example.org", ".co.uk"])}/`;
    assert.equal(validateLensTarget(name).ok, true, `seed ${seed}, case ${n}: ${name} was refused`);

    const first = (0xfc00 + r.int(0, 0x1ff)).toString(16);
    const address = `https://[${first}::${r.u32().toString(16).slice(0, 4)}]/`;
    assert.equal(validateLensTarget(address).ok, false, `seed ${seed}, case ${n}: ${address} was allowed`);
  }
});

test("the two sites that were refused are read, and the ULA examples still are not", () => {
  assert.equal(validateLensTarget("https://fdic.gov/").ok, true);
  assert.equal(validateLensTarget("https://www.fcbarcelona.com/").ok, true);
  assert.equal(validateLensTarget("https://[fd00::1]/").ok, false);
  assert.equal(validateLensTarget("https://[fc00::]/").ok, false);
  assert.equal(validateLensTarget("https://[fe00::1]/").ok, true);
});
