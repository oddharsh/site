// BLAKE3, default hash mode with a 32-byte output, in plain TypeScript.
//
// It exists for one caller: tools/upload-version.ts names each static asset by
// the hash wrangler uses, which is the first 32 hex characters of
// BLAKE3(base64(file) + extension) (wrangler 4.171.0, `createFileHasher` in
// workers-utils/src/asset-hash.ts). Matching it byte for byte is what lets an
// upload from either tool reuse the assets the other already sent. Bun has no
// BLAKE3 (`new Bun.CryptoHasher("blake3")` throws on 1.4.6, checked
// 2026-12-06), Node's crypto has none, and wrangler bundles its hash-wasm copy
// where nothing can import it.
//
// Follows the reference implementation in the BLAKE3 paper, section 5, with no
// keyed or derive-key mode and no extended output. The official test vectors
// pin it (tools/tests/contract-blake3-matches-the-reference-vectors.test.ts).

const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19] as const;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

// The message schedule for each of the 7 rounds: round r reads word
// SCHEDULE[r][i] where round 0 reads word i, each round permuting the last.
const PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const SCHEDULE: number[][] = [Array.from({ length: 16 }, (_, i) => i)];
for (let round = 1; round < 7; round++) SCHEDULE.push(PERMUTATION.map((i) => SCHEDULE[round - 1][i]));

const state = new Uint32Array(16);

function g(a: number, b: number, c: number, d: number, x: number, y: number): void {
  const v = state;
  v[a] = (v[a] + v[b] + x) | 0;
  v[d] = ((v[d] ^ v[a]) >>> 16) | ((v[d] ^ v[a]) << 16);
  v[c] = (v[c] + v[d]) | 0;
  v[b] = ((v[b] ^ v[c]) >>> 12) | ((v[b] ^ v[c]) << 20);
  v[a] = (v[a] + v[b] + y) | 0;
  v[d] = ((v[d] ^ v[a]) >>> 8) | ((v[d] ^ v[a]) << 24);
  v[c] = (v[c] + v[d]) | 0;
  v[b] = ((v[b] ^ v[c]) >>> 7) | ((v[b] ^ v[c]) << 25);
}

/** The compression function, truncated to the 8 words a chaining value or a 32-byte root needs. Writes `out`. */
function compress(cv: Uint32Array, block: Uint32Array, counter: number, blockLen: number, flags: number, out: Uint32Array): void {
  const v = state;
  for (let i = 0; i < 8; i++) v[i] = cv[i];
  for (let i = 0; i < 4; i++) v[8 + i] = IV[i];
  v[12] = counter >>> 0;
  v[13] = Math.floor(counter / 0x1_0000_0000);
  v[14] = blockLen;
  v[15] = flags;
  for (const s of SCHEDULE) {
    g(0, 4, 8, 12, block[s[0]], block[s[1]]);
    g(1, 5, 9, 13, block[s[2]], block[s[3]]);
    g(2, 6, 10, 14, block[s[4]], block[s[5]]);
    g(3, 7, 11, 15, block[s[6]], block[s[7]]);
    g(0, 5, 10, 15, block[s[8]], block[s[9]]);
    g(1, 6, 11, 12, block[s[10]], block[s[11]]);
    g(2, 7, 8, 13, block[s[12]], block[s[13]]);
    g(3, 4, 9, 14, block[s[14]], block[s[15]]);
  }
  for (let i = 0; i < 8; i++) out[i] = v[i] ^ v[i + 8];
}

/** Little-endian words of input[start, start + length), zero-padded to one block. */
function loadBlock(input: Uint8Array, start: number, length: number, block: Uint32Array): void {
  block.fill(0);
  for (let i = 0; i < length; i++) block[i >> 2] |= input[start + i] << ((i & 3) * 8);
}

/** BLAKE3 of `input`, 32 bytes. */
export function blake3(input: Uint8Array): Uint8Array {
  const block = new Uint32Array(16);
  const chunkCount = Math.max(1, Math.ceil(input.length / CHUNK_LEN));
  // One chaining value per completed left subtree, deepest last (paper, 5.1.2).
  const stack: Uint32Array[] = [];
  let cv = new Uint32Array(8);
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const chunkStart = chunk * CHUNK_LEN;
    const chunkLen = Math.min(CHUNK_LEN, input.length - chunkStart);
    const blockCount = Math.max(1, Math.ceil(chunkLen / BLOCK_LEN));
    const isLast = chunk === chunkCount - 1;
    cv = Uint32Array.from(IV);
    for (let b = 0; b < blockCount; b++) {
      const blockLen = Math.min(BLOCK_LEN, chunkLen - b * BLOCK_LEN);
      loadBlock(input, chunkStart + b * BLOCK_LEN, blockLen, block);
      let flags = b === 0 ? CHUNK_START : 0;
      if (b === blockCount - 1) flags |= CHUNK_END;
      if (b === blockCount - 1 && chunkCount === 1) flags |= ROOT;
      compress(cv, block, chunk, blockLen, flags, cv);
    }
    if (isLast) break;
    // Merge every subtree this chunk completes: one per trailing zero bit of the chunk total.
    for (let total = chunk + 1; (total & 1) === 0; total >>= 1) {
      const left = stack.pop();
      if (left === undefined) throw new Error("blake3: subtree stack underflow");
      block.set(left, 0);
      block.set(cv, 8);
      compress(Uint32Array.from(IV), block, 0, BLOCK_LEN, PARENT, cv);
    }
    stack.push(cv);
  }
  while (stack.length > 0) {
    const left = stack.pop() as Uint32Array; // SAFETY: the loop condition just proved the stack non-empty
    block.set(left, 0);
    block.set(cv, 8);
    compress(Uint32Array.from(IV), block, 0, BLOCK_LEN, stack.length === 0 ? PARENT | ROOT : PARENT, cv);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = (cv[i >> 2] >>> ((i & 3) * 8)) & 0xff;
  return out;
}
