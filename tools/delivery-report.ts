// Private readback. Run after deployment with Account Analytics Read.
import { parseArgs } from "node:util";
import { cf } from "./lib/cf.ts";
import { asRecord, asText } from "../src/worker/lib/parse.ts";
import { SPECULATION_DATASET } from "../src/worker/speculation.ts";

const sum = (i: number) => "SUM(double" + i + " * _sample_interval)";
const weight = "SUM(_sample_interval)";
export function deliveryQueries(days: number) {
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("Expected 1–90 days");
  const since = " FROM " + SPECULATION_DATASET + " WHERE timestamp > NOW() - INTERVAL '" + days + "' DAY ";
  const network = "blob1='view' AND blob10='navigate' AND blob11='network'";
  const query = (columns: string[], metrics: string[], where: string) => {
    const group = columns.map((c) => c.split(" AS ")[0]);
    return (
      "SELECT " +
      [...columns, weight + " AS n", "COUNT() AS samples", ...metrics].join(", ") +
      since +
      "AND (" +
      where +
      ") GROUP BY " +
      group.join(", ") +
      " ORDER BY n DESC LIMIT 10000 FORMAT JSON"
    );
  };
  return {
    downloads: query(["blob2 AS build", "blob3 AS engine", "blob4 AS coding"], [sum(2) + " AS knownBytes", sum(3) + " AS knownLengths"], "blob1='dictionary'"),
    depth: query(
      ["blob14 AS depth", "blob9 AS engine", "blob11 AS delivery", "blob13 AS previous", "blob5 AS held", "blob6 AS offered", "blob7 AS coding"],
      [sum(2) + " AS bytes"],
      "blob1='view' AND blob10='navigate'",
    ),
    readiness: query(
      ["blob14 AS depth", "blob9 AS engine", "blob8 AS build", "blob11 AS delivery", "blob5 AS held"],
      [],
      "blob1='view' AND blob10='navigate' AND blob13='yes' AND blob11!='cached'",
    ),
    speculation: query(
      ["blob2 AS src", "blob3 AS dest", "blob4 AS trigger", "blob8 AS build", "blob9 AS engine", "blob1 AS kind"],
      [sum(2) + " AS bytes", sum(3) + " AS measured", sum(8) + " AS visibleBytesKnown"],
      "blob1='proposal' OR (blob1='view' AND blob11 IN ('prefetch','prerender') AND blob4!='direct')",
    ),
    codecs: query(
      ["blob3 AS dest", "blob8 AS build", "blob9 AS engine", "blob12 AS device", "blob16 AS sizeclass", "blob7 AS coding"],
      [
        sum(2) + " AS bytes",
        sum(3) + " AS raw",
        sum(4) + " AS download",
        sum(5) + " AS headers",
        sum(6) + " AS paint",
        sum(7) + " AS paints",
        "quantileWeighted(0.75)(double4, _sample_interval) AS p75ms",
      ],
      network + " AND blob15='both' AND blob5='family' AND blob7 IN ('dcb','dcz') AND double2>0 AND double3>0",
    ),
  };
}

type Row = Record<string, unknown>;
function number(row: Row, key: string) {
  const value = row[key];
  const n = Number(value);
  if (value == null || value === "" || !Number.isFinite(n) || n < 0) throw new Error("Invalid " + key);
  return n;
}
function mean(total: number, count: number) {
  return count ? Math.round((total / count) * 100) / 100 : null;
}
export function speculationCosts(rows: Row[]) {
  const groups = new Map<
    string,
    {
      src: string;
      dest: string;
      trigger: string;
      build: string;
      engine: string;
      requests: number;
      used: number;
      bytes: number;
      known: number;
      usedBytes: number;
      observed: number;
    }
  >();
  for (const r of rows) {
    const [src, dest, trigger, build, engine] = ["src", "dest", "trigger", "build", "engine"].map((k) => asText(r[k], "unknown"));
    const key = JSON.stringify([src, dest, trigger, build, engine]);
    const g = groups.getOrInsertComputed(key, () => ({
      src,
      dest,
      trigger,
      build,
      engine,
      requests: 0,
      used: 0,
      bytes: 0,
      known: 0,
      usedBytes: 0,
      observed: 0,
    }));
    if (r.kind === "proposal") {
      g.requests += number(r, "n");
      g.bytes += number(r, "bytes");
      g.known += number(r, "measured");
    } else if (r.kind === "view") {
      g.used += number(r, "n");
      g.observed += number(r, "visibleBytesKnown");
      g.usedBytes += number(r, "bytes");
    }
  }
  return [...groups.values()].map(({ bytes, known, usedBytes, ...g }) => ({
    ...g,
    known,
    estimatedUnusedBytes: g.observed === g.used && known === g.requests && known > 0 && g.used <= g.requests && usedBytes <= bytes ? bytes - usedBytes : null,
  }));
}
export function readiness(rows: Row[]) {
  const groups = new Map<string, { depth: string; engine: string; build: string; delivery: string; offers: number; ready: number; samples: number }>();
  for (const row of rows) {
    const [depth, engine, build, delivery] = ["depth", "engine", "build", "delivery"].map((k) => asText(row[k], "unknown"));
    const key = JSON.stringify([depth, engine, build, delivery]);
    const group = groups.getOrInsertComputed(key, () => ({ depth, engine, build, delivery, offers: 0, ready: 0, samples: 0 }));
    group.offers += number(row, "n");
    group.samples += number(row, "samples");
    if (row.held === "family") group.ready += number(row, "n");
  }
  return [...groups.values()].map((g) => ({ ...g, readyPct: mean(g.ready * 100, g.offers) }));
}
export function codecCosts(rows: Row[]) {
  return rows.map((row) => {
    const n = number(row, "n");
    return {
      dest: row.dest,
      build: row.build,
      engine: row.engine,
      device: row.device,
      size: row.sizeclass,
      coding: row.coding,
      n,
      samples: number(row, "samples"),
      avgBytes: mean(number(row, "bytes"), n),
      avgRaw: mean(number(row, "raw"), n),
      avgHeadersMs: mean(number(row, "headers"), n),
      avgDownloadMs: mean(number(row, "download"), n),
      p75DownloadMs: number(row, "p75ms"),
      paintCount: number(row, "paints"),
      avgPaintMs: mean(number(row, "paint"), number(row, "paints")),
    };
  });
}
if (import.meta.main) {
  const { values } = parseArgs({ options: { days: { type: "string", default: "30" } } });
  for (const [name, sql] of Object.entries(deliveryQueries(Number(values.days)))) {
    const data = asRecord(await cf(["analytics-engine", "sql", "query", "--body", sql]))?.data;
    if (!Array.isArray(data) || data.length >= 10000) throw new Error("Missing or truncated delivery data. Try fewer days.");
    const rows = data.map((r) => {
      const row = asRecord(r);
      if (!row) throw new Error("Malformed delivery row");
      return row;
    });
    console.log(name);
    if (!rows.length) {
      console.log("No observations yet.");
      continue;
    }
    console.table(name === "readiness" ? readiness(rows) : name === "speculation" ? speculationCosts(rows) : name === "codecs" ? codecCosts(rows) : rows);
  }
}
