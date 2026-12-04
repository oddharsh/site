// ── the SSRF floor refuses every spelling of a private IPv4 address ─────────
// validateLensTarget answered `ok: true` for https://[::ffff:169.254.169.254]/
// until 2026-08-08 (41801ef5), because the WHATWG parser rewrites that host to
// [::ffff:a9fe:a9fe] and the guard knew only the dotted spelling. The test that
// shipped with the first attempt called privateHostBlocked with a string no URL
// produces, so this one goes through the URL door and generates the spellings.
//
// The property: for any IPv4 address, every way a visitor can write it in a URL
// gets the same verdict, and that verdict agrees with the range table below.
// The IPv6 forms that embed an IPv4 address (mapped, translated, compatible,
// NAT64, 6to4) get the embedded address's verdict.
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { rng } from "../../../../tools/lib/sim-world.ts";
import { validateLensTarget } from "../public-fetch.ts";

// [first address, prefix length] for every range privateHostBlocked documents.
const PRIVATE_V4: [number, number][] = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xc0a80000, 16],
  [0xac100000, 12],
  [0x64400000, 10],
  [0xe0000000, 3],
];
const inRange = (ip: number, [base, bits]: [number, number]) => ip >>> (32 - bits) === base >>> (32 - bits);
const privateV4 = (ip: number) => PRIVATE_V4.some((r) => inRange(ip, r));

const octets = (ip: number) => [ip >>> 24, (ip >>> 16) & 0xff, (ip >>> 8) & 0xff, ip & 0xff];
const hex16 = (n: number) => n.toString(16);

// Each spelling parses, under new URL(), to the same address.
const SPELLINGS: ((ip: number) => string)[] = [
  (ip) => octets(ip).join("."),
  (ip) => octets(ip).join(".") + ".",
  (ip) => String(ip),
  (ip) => "0x" + ip.toString(16),
  (ip) =>
    octets(ip)
      .map((o) => "0" + o.toString(8))
      .join("."),
  (ip) => `${ip >>> 24}.${(ip >>> 16) & 0xff}.${ip & 0xffff}`,
  (ip) => `${ip >>> 24}.${ip & 0xffffff}`,
  (ip) => `[::ffff:${octets(ip).join(".")}]`,
  (ip) => `[::FFFF:${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}]`,
  (ip) => `[0:0:0:0:0:ffff:${octets(ip).join(".")}]`,
];

function address(r: ReturnType<typeof rng>) {
  if (r.int(0, 1) === 0) return r.u32();
  const [base, bits] = r.pick(PRIVATE_V4);
  return (base | (r.u32() >>> bits)) >>> 0;
}

test("every URL spelling of an IPv4 address gets the range table's verdict", () => {
  const seed = 0x41801ef5;
  const r = rng(seed);
  for (let n = 0; n < 4000; n++) {
    const ip = address(r);
    const spell = r.pick(SPELLINGS);
    const url = `${r.pick(["http", "https"])}://${spell(ip)}/${r.pick(["", "x", "a/b?q=1"])}`;
    assert.equal(validateLensTarget(url).ok, !privateV4(ip), `seed ${seed}, case ${n}: ${url} (${octets(ip).join(".")})`);
  }
});

// Each IPv6 prefix that carries an IPv4 address in its low or high bits. A
// v4-compatible ::a.b.c.d is deprecated (RFC 4291) and still parses.
const EMBEDDINGS: ((ip: number) => string)[] = [
  (ip) => `[::ffff:0:${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}]`,
  (ip) => `[::ffff:0:${octets(ip).join(".")}]`,
  (ip) => `[::${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}]`,
  (ip) => `[::${octets(ip).join(".")}]`,
  (ip) => `[64:ff9b::${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}]`,
  (ip) => `[64:FF9B::${octets(ip).join(".")}]`,
  (ip) => `[2002:${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}::]`,
  (ip) => `[2002:${hex16(ip >>> 16)}:${hex16(ip & 0xffff)}:${hex16(ip & 0xff)}::1]`,
];

test("an IPv6 address that embeds an IPv4 one gets the embedded address's verdict", () => {
  const seed = 0x2002;
  const r = rng(seed);
  for (let n = 0; n < 4000; n++) {
    const ip = address(r);
    const url = `https://${r.pick(EMBEDDINGS)(ip)}/`;
    assert.equal(validateLensTarget(url).ok, !privateV4(ip), `seed ${seed}, case ${n}: ${url} (${octets(ip).join(".")})`);
  }
  // Local-use NAT64 (RFC 8215) maps into a network's own space, so all of it is refused.
  assert.equal(validateLensTarget("https://[64:ff9b:1::808:808]/").ok, false);
  assert.equal(validateLensTarget("https://[64:ff9b::808:808]/").ok, true);
  assert.equal(validateLensTarget("https://[2002:808:808::]/").ok, true);
  assert.equal(validateLensTarget("https://[::ffff:0:a9fe:a9fe]/").ok, false);
  assert.deepEqual(
    ["[::]", "[::1]", "[0::0]", "[fe80::1]", "[fd00::1]", "[2606:4700:4700::1111]", "[2001:db8::7f00:1]"].map((h) => validateLensTarget(`https://${h}/`).ok),
    [false, false, false, false, false, true, true],
  );
});

// A trailing dot is a legal absolute name (4a19e405). new URL() keeps it on a
// name and drops it from an IPv4 address, so only names exercise that hunk.
const PRIVATE_NAMES = ["localhost", "a.localhost", "printer.local", "metadata.google.internal", "x.onion"];
const PUBLIC_NAMES = ["example.com", "localhost.example", "local.example.org", "internal.dev"];

test("every spelling of a name gets the verdict of its plain form", () => {
  const seed = 0x4a19e405;
  const r = rng(seed);
  const flipCase = (s: string) => s.replace(/[a-z]/g, (c) => (r.int(0, 1) ? c.toUpperCase() : c));
  for (let n = 0; n < 2000; n++) {
    const blocked = r.int(0, 1) === 0;
    const name = r.pick(blocked ? PRIVATE_NAMES : PUBLIC_NAMES);
    const url = `https://${flipCase(name)}${r.pick(["", "."])}${r.pick(["", ":443"])}/`;
    assert.equal(validateLensTarget(url).ok, !blocked, `seed ${seed}, case ${n}: ${url}`);
  }
});

test("the metadata address in the spelling production saw is refused", () => {
  assert.equal(new URL("https://[::ffff:169.254.169.254]/").hostname, "[::ffff:a9fe:a9fe]");
  assert.equal(validateLensTarget("https://[::ffff:169.254.169.254]/").ok, false);
  assert.equal(validateLensTarget("https://[::ffff:a9fe:a9fe]/").ok, false);
  assert.equal(validateLensTarget("https://[::ffff:5db8:d822]/").ok, true);
});
