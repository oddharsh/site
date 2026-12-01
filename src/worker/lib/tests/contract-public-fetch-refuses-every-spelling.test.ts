// ── the SSRF floor refuses every spelling of a private IPv4 address ─────────
// validateLensTarget answered `ok: true` for https://[::ffff:169.254.169.254]/
// until 2026-08-08 (41801ef5), because the WHATWG parser rewrites that host to
// [::ffff:a9fe:a9fe] and the guard knew only the dotted spelling. The test that
// shipped with the first attempt called privateHostBlocked with a string no URL
// produces, so this one goes through the URL door and generates the spellings.
//
// The property: for any IPv4 address, every way a visitor can write it in a URL
// gets the same verdict, and that verdict agrees with the range table below.
// Out of scope on purpose: IPv6 forms that embed a v4 address without the
// ::ffff:0:0/96 prefix (NAT64, 6to4, v4-compatible); the floor never claimed them.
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
