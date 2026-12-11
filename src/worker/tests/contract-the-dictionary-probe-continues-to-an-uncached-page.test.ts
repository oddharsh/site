// The canary's dictionary probe reads whether production offers the page
// dictionary to a visit that continues (#1830). A page on Workers Cache answers
// with the offer decision of whichever request filled it, so the probe's
// same-origin hop has to land on a page the Worker answers itself. `/` is
// cached, and the probe read "never fetched the offered dictionary" from
// Seattle on 2026-12-11 because that colo's copy carried no link (gotcha 138).
import { DICTIONARY_HOP } from "../../../tools/canary-browsers.ts";
import { CACHEABLE_PATHS } from "../routes.ts";
import { assert, test } from "../../../tools/tests/contract-shared.ts";

test("the dictionary probe's hop is a page the Worker answers on every request", () => {
  assert.equal(
    CACHEABLE_PATHS.has(DICTIONARY_HOP),
    false,
    `${DICTIONARY_HOP} is on Workers Cache; point DICTIONARY_HOP at a page routes.ts does not mark cacheable`,
  );
});

test("CONTROL: the set this reads holds the page the probe lands on", () => {
  assert.equal(CACHEABLE_PATHS.has("/"), true);
});
