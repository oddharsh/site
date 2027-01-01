// check-fresh.ts: is any feed production serves older than it should be?
// `bun run fresh:check [--base https://host]`, and every night from
// .github/workflows/production-browser.yml. lib/feed-age.ts holds the feeds,
// their limits and why an old one raises no error of its own.
//
// It reads 8 public URLs and needs no credential. Exit 0: every feed is young
// enough. 1: at least one isn't, each on a STALE line. 2: most of them answered
// no 200, which is an outage or a bot block and says nothing about the feeds.
import { parseArgs } from "node:util";
import { FEEDS, judgeFeed } from "./lib/feed-age.ts";
import type { Answer } from "./lib/feed-age.ts";

const { values } = parseArgs({ options: { base: { type: "string", default: "https://aadhar.sh" } } });
// Past the 10 seconds the edge may hold a failed coffee answer (coffee.ts).
const RETRY_MS = 15_000;
// "bot" keeps it out of the visit count (PEEK_UA in src/worker/counter.ts).
const headers = { "user-agent": "aadhar-sh-fresh-check/1.0 (+https://aadhar.sh/bot)" };

async function read(path: string): Promise<Answer | null> {
  try {
    const res = await fetch(new URL(path, values.base), { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: await res.text() };
  } catch {
    return null;
  }
}

// One more try for a feed that fails, so a dropped connection or a release
// landing mid-read doesn't file an issue. It also gives a stale feed the answer
// its first read had the Worker rebuild, where the edge didn't keep the old one.
async function settled(path: string) {
  const first = await read(path);
  const verdict = judgeFeed(path, first, Date.now());
  if (verdict.ok) return { status: first?.status, ...verdict };
  await Bun.sleep(RETRY_MS);
  const second = (await read(path)) ?? first;
  return { status: second?.status, ...judgeFeed(path, second, Date.now()) };
}

const paths = Object.keys(FEEDS);
const verdicts = await Promise.all(paths.map(settled));
for (const { path, ok, says } of verdicts) console.log(`${ok ? "ok   " : "STALE"} ${path} ${says}`);

const answered = verdicts.filter((v) => v.status === 200).length;
if (answered * 2 <= paths.length) {
  console.error(
    `fresh:check: ${answered} of ${paths.length} feeds at ${values.base} answered 200, so this can't judge their age. Check the site and the network, then run it again.`,
  );
  process.exit(2);
}
const stale = verdicts.filter((v) => !v.ok).length;
console.log(`fresh:check: ${stale} of ${paths.length} feeds at ${values.base} need a look`);
process.exit(stale ? 1 : 0);
