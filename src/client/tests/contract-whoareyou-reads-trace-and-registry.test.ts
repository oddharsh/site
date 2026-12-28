// ── /whoareyou: what the visitor's browser reads about itself ──────────────
//
// parseTrace and rdapFields turn /cdn-cgi/trace and RDAP answers into the rows
// the page shows. They run only in the visitor's browser, so these cases are the
// one place they meet a recorded answer before a visitor's does.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { withConnectSrcFor } from "../../worker/lib/csp-policy.ts";
import { RDAP_LOOKUP, parseTrace, rdapFields } from "../whoareyou.ts";

// rdap.arin.net/registry/ip/128.59.105.24 on 2026-12-18, cut to the fields
// rdapFields reads plus the technical entity it must skip.
const ARIN_COLUMBIA = {
  name: "CU-NET-128-59",
  handle: "NET-128-59-0-0-1",
  type: "DIRECT ALLOCATION",
  startAddress: "128.59.0.0",
  endAddress: "128.59.255.255",
  cidr0_cidrs: [{ v4prefix: "128.59.0.0", length: 16 }],
  events: [
    { eventAction: "last changed", eventDate: "2025-12-08T17:17:58-05:00" },
    { eventAction: "registration", eventDate: "1985-02-05T00:00:00-05:00" },
  ],
  entities: [
    { roles: ["technical"], vcardArray: ["vcard", [["fn", {}, "text", "Columbia University Computer Operations"]]] },
    { roles: ["registrant"], vcardArray: ["vcard", [["fn", {}, "text", "Columbia University"]]] },
  ],
};

test("rdapFields reads the registrant, network, range and dates from an ARIN answer", () => {
  assert.deepEqual(rdapFields(ARIN_COLUMBIA), {
    owner: "Columbia University",
    network: "CU-NET-128-59 (direct allocation)",
    range: "128.59.0.0/16",
    registered: "1985-02-05 (changed 2025-12-08)",
  });
});

test("rdapFields falls back to the address span and reads a sparse answer as nulls", () => {
  assert.deepEqual(rdapFields({ handle: "NET-1", startAddress: "10.0.0.0", endAddress: "10.0.0.255" }), {
    owner: null,
    network: "NET-1",
    range: "10.0.0.0 to 10.0.0.255",
    registered: null,
  });
  assert.deepEqual(rdapFields({}), { owner: null, network: null, range: null, registered: null });
});

test("the registry lookup goes to ARIN, an origin /whoareyou's connect-src admits and /privacy's does not", () => {
  const origin = new URL(RDAP_LOOKUP).origin;
  assert.equal(origin, "https://rdap.arin.net");
  assert.ok(withConnectSrcFor("/whoareyou", "connect-src 'self';").split(" ").includes(origin));
  assert.equal(withConnectSrcFor("/privacy", "connect-src 'self';"), "connect-src 'self';");
});

test("parseTrace reads key=value lines, splitting at the first = and skipping lines without one", () => {
  assert.deepEqual(parseTrace("fl=12f34\nip=2600:4000::1\nuag=a=b\n\nnoise\n"), { fl: "12f34", ip: "2600:4000::1", uag: "a=b" });
  assert.deepEqual(parseTrace(""), {});
});
