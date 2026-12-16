// ── the Build Output cf uploads leaves cf nothing to provision ──────────────
import assert from "node:assert/strict";
import test from "node:test";
import { assertNothingToProvision } from "../lib/build-output.ts";

// `cf workers versions create` provisions and auto-creates on every upload, with
// no flag to stop it (gotcha 50), so build-output.ts refuses to write a tree
// that leaves it anything to create. These are the three ways a binding can.
const BUCKETS = new Set(["aadhar-photos"]);

test("bindings that name existing resources pass", () => {
  assert.equal(
    assertNothingToProvision(
      {
        RN_KV: { type: "kv", id: "3cb8a107c58e47dc9244e75b33401f36" },
        RESTORE_DB: { type: "d1", id: "88c8daf1-3a36-4f8e-a2ad-dba8a74e1b9f", name: "aadhar-restore" },
        PHOTOS_R2: { type: "r2", name: "aadhar-photos" },
        ASSETS: { type: "assets" },
        // lwe-ask's index: cf's provisioner has no Vectorize handler.
        VECTORIZE: { type: "vectorize", name: "lwe-passages" },
      },
      BUCKETS,
    ),
    undefined,
  );
});

test("a KV binding without an id fails before upload", () => {
  assert.throws(() => assertNothingToProvision({ RN_KV: { type: "kv" } }, BUCKETS), {
    message: "build-output: RN_KV (kv) has no id in cloudflare.config.ts, so the upload would create one",
  });
});

test("an R2 bucket config/infra.json does not declare fails before upload", () => {
  assert.throws(() => assertNothingToProvision({ PHOTOS_R2: { type: "r2", name: "aadhar-photo" } }, BUCKETS), {
    message: 'build-output: PHOTOS_R2 names R2 bucket "aadhar-photo", which config/infra.json does not declare, so the upload would create it',
  });
});

test("a binding type cf can provision and the guard has no rule for fails closed", () => {
  assert.throws(() => assertNothingToProvision({ JOBS: { type: "queue", name: "jobs" } }, BUCKETS), {
    message: "build-output: JOBS is a queue binding, which this guard has no rule for, and cf may provision it on upload",
  });
});
