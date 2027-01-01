// feed-age.ts: how old may each of production's feeds be, and is it older? The
// verdicts behind `bun run fresh:check`, which does the reading.
//
// Every feed here answers 200 with its last good copy when its source dies, by
// design, so no error is ever logged. /reading stood still for 33 days after
// 2026-11-28 and the GitHub card for 28 after 2026-12-03, and a person noticed
// both (2026-12-31). The one trace a dead source leaves is a date that stops
// moving, and each feed already publishes its own.
//
// It sees age alone. Wrong data under a fresh date passes, which is the
// handlers' job to refuse.
import { asList, asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";

export type Answer = { status: number; body: string };
type Feed = {
  /** Days the date may lag. Each is a few missed refreshes, so one bad night passes. */
  days: number;
  /** When the data was last read from its source. */
  at: (body: string) => string | null | undefined;
  /** What is wrong besides age, or null. Judged first, since an empty feed can carry today's date. */
  wrong?: (body: string) => string | null;
};

const json = (body: string) => {
  try {
    return asRecord(JSON.parse(body));
  } catch {
    return null;
  }
};
const field = (key: string) => (body: string) => asText(json(body)?.[key]);

export const FEEDS: Record<string, Feed | { healthy: (body: string) => string | null }> = {
  // This and /github.json are rebuilt behind a visit, so on a quiet day this read
  // judges what last night's read fetched. 5 days lets 2 rebuilds in a row fail.
  "/reading/list.html": {
    days: 5,
    at: (body) => /last synced (\d{4}-\d\d-\d\d)/.exec(body)?.[1],
    wrong: (body) => (/class="rd-item"/.test(body) ? null : "no links in the list"),
  },
  "/github.json": { days: 5, at: field("fetchedAt") },
  "/rn/tracks": { days: 3, at: field("fetched_at") },
  // Crawled once a day by cron. A crawl where 1 firm of 20 answers still publishes.
  "/around/json": {
    days: 2,
    at: field("crawledAt"),
    wrong: (body) => {
      const rows = asList(json(body)?.results);
      const errors = rows.filter((row) => asRecord(row)?.error).length;
      return rows.length > errors * 2 ? null : `${rows.length - errors} of ${rows.length} firms answered`;
    },
  },
  // perf-history.yml adds a point on a night that had commits, and main has gone
  // 12 days without one (2026-06-18 to 06-30). `generated` is the time of this
  // answer, so only the points say how old the series is.
  "/garage/dyno.json": {
    days: 21,
    at: (body) =>
      asList(json(body)?.points)
        .map((point) => asText(asRecord(point)?.ts) ?? "")
        .reduce((newest, ts) => (ts > newest ? ts : newest), ""),
  },
  // Swept on Mondays. `lastYmd` moves when 1 site of 16 lands, so the sweep's own
  // record has to show fewer than half stopped short. No record judges nothing.
  "/lens/census.json": {
    days: 9,
    at: field("lastYmd"),
    wrong: (body) => {
      const sweep = asRecord(json(body)?.lastSweep);
      const problems = asList(sweep?.problems).length;
      const recorded = asNumber(sweep?.recorded) ?? 0;
      return problems > 0 && problems * 2 >= recorded ? `${problems} of ${recorded} census scans failed` : null;
    },
  },
  // Serendipity judges its own age (syncHealthLine), and `stale` is the state it
  // says needs a person; `error` is one failed tick.
  "/serendipity/events.html": {
    healthy: (body) => {
      const state = /data-sync="([a-z]+)"/.exec(body)?.[1];
      return state === "ok" || state === "error" ? null : `the Luma sync line reads ${state ?? "nothing"}`;
    },
  },
  // It refreshes the calendar before answering and is a 503 when it can't.
  "/coffee/availability.json": { healthy: (body) => (json(body)?.available === true ? null : "the calendar can't be read") },
};

export type Verdict = { path: string; ok: boolean; says: string };

/** `answer` is null when nothing came back at all. */
export function judgeFeed(path: string, answer: Answer | null, now: number): Verdict {
  const feed = FEEDS[path];
  const verdict = (ok: boolean, says: string): Verdict => ({ path, ok, says });
  if (!feed) throw new Error(`${path} is not in FEEDS (tools/lib/feed-age.ts)`);
  if (!answer) return verdict(false, "no answer");
  if (answer.status !== 200) return verdict(false, `answered ${answer.status}`);
  if ("healthy" in feed) {
    const wrong = feed.healthy(answer.body);
    return verdict(!wrong, wrong ?? "healthy by its own account");
  }
  const wrong = feed.wrong?.(answer.body);
  if (wrong) return verdict(false, wrong);
  const at = feed.at(answer.body);
  const read = Date.parse(at ?? "");
  if (!Number.isFinite(read)) return verdict(false, "carries no date");
  const age = (now - read) / 86_400_000;
  return verdict(age <= feed.days, `${age.toFixed(1)} days old, limit ${feed.days}`);
}
