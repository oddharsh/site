import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { assert, test } from "./contract-shared.ts";
import { buildCache } from "../lib/build-cache.ts";
import { createEncoders } from "../build/context.ts";

test("the build emits a Brotli frame that needs its dictionary and reconstructs the target", async () => {
  const dictionary = Buffer.from(Array.from({ length: 512 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")).join(""));
  const bytes = Buffer.concat([dictionary.subarray(5000, 15000), Buffer.from("updated")]);
  const { dcbBatch } = createEncoders(buildCache({ enabled: false }), "test");
  const [frame] = await dcbBatch([{ bytes, dictionary }]);
  const options = { dictionary, maxOutputLength: bytes.length };
  assert.deepEqual(brotliDecompressSync(frame, options), bytes);
  assert.throws(() => brotliDecompressSync(frame));
});
