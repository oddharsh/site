# When does DCZ deliver usable HTML sooner than DCB?

On an Apple M3 Max in headless Chrome 159.0.8154.113, the warm-dictionary fetch crossover was **roughly 75–90 Mbps** at normal speed. DCB led through 60 Mbps and DCZ led from 100 Mbps. At 2× slowdown the transition looks like 50–100 Mbps, with an inconclusive result even at 120. At 4× the useful bounds widen to 40–120 Mbps and the faster links remain noisy. There is no reliable CPU-specific switching rule here.

## Results

Median milliseconds for DCB minus DCZ [95% interval]. Negative favors DCB. Build b4bff34f5, dictionary 5809cec9. Each cell has 200 pairs, or 320 at 40, 60, 75, 90 and 120 Mbps.

| Mbps | 1× | 2× | 4× |
| ---: | ---: | ---: | ---: |
| 5 | -1.593 [-1.605, -1.555] | -1.515 [-1.602, -1.430] | -1.387 [-1.500, -1.320] |
| 20 | -0.282 [-0.297, -0.267] | -0.278 [-0.315, -0.250] | -0.233 [-0.305, -0.178] |
| 40 | -0.085 [-0.095, -0.073] | -0.060 [-0.100, -0.035] | -0.122 [-0.183, -0.073] |
| 50 | -0.055 [-0.068, -0.042] | -0.050 [-0.065, -0.035] | -0.002 [-0.065, 0.033] |
| 60 | -0.025 [-0.035, -0.020] | -0.012 [-0.032, 0.010] | -0.022 [-0.072, 0.025] |
| 75 | -0.005 [-0.015, 0.000] | 0.015 [0.000, 0.025] | -0.035 [-0.097, 0.037] |
| 90 | 0.002 [-0.005, 0.010] | 0.000 [-0.020, 0.020] | 0.010 [-0.047, 0.070] |
| 100 | 0.020 [0.015, 0.025] | 0.025 [0.005, 0.045] | 0.032 [-0.010, 0.125] |
| 120 | 0.015 [0.005, 0.025] | 0.013 [-0.010, 0.025] | 0.080 [0.040, 0.155] |
| 200 | 0.050 [0.040, 0.058] | 0.025 [0.010, 0.042] | 0.123 [0.030, 0.193] |
| 400 | 0.065 [0.057, 0.070] | 0.045 [0.023, 0.063] | 0.037 [-0.020, 0.125] |
| 1000 | 0.080 [0.067, 0.090] | 0.040 [0.020, 0.065] | 0.025 [-0.030, 0.073] |
| open | 0.093 [0.085, 0.100] | 0.040 [0.022, 0.063] | 0.088 [0.005, 0.155] |

The five pages saved 563 B (/), 1,108 B (/garage), 1,164 B (/lens), 1,357 B (/pixel-peeper) and 104 B (/reading) with DCB. At 5 Mbps and 1× the individual median gains ranged from 0.215 to 1.942 ms. This mix gives larger savings than the 557 B average across all 74 pairs. Native decoding averaged 43.4 µs for DCB and 19.4 µs for DCZ across those 74. Adding transfer and decode time gives a theoretical 185 Mbps on this build. That calculation misses browser overhead, streaming and differences in the sample and statistic.

The broad sweep's JavaScript probe took 3.44, 7.24 and 14.36 ms. Its median and p95 pacing errors were 0.001 and 0.082 ms. The DCZ-only control (1,440 pairs at 20, 75 and open) included zero in all nine intervals. At 4× and 75 Mbps the control alone ranged from −0.130 to +0.065 ms.

For 384 navigation pairs on / and /garage, DCB reached domInteractive 1.37 ms sooner at 5 Mbps and 1×, but 2.05 ms later at 50 Mbps and 1×. Every FCP interval included zero across 5, 50, 200 and open at all three CPU settings. Treat the fetch crossover as a delivery result. It gives little reason to change production routing on its own. The test excludes acquisition cost and does not measure whole visits.

## Reproduce

From this branch with the pinned Bun dependencies, Node 26 and Google Chrome installed, run these sequentially on an idle machine. Add `--smoke` to a plain fetch or nav run for a quick correctness check.

```sh
bun run build
node docs/experiments/browser-codecs.ts fetch > fetch.jsonl
SEED=251 node docs/experiments/browser-codecs.ts fetch --refine > refine.jsonl
SEED=782 node docs/experiments/browser-codecs.ts fetch --placebo > placebo.jsonl
node docs/experiments/browser-codecs.ts nav > nav.jsonl
node docs/experiments/codec-summary.ts fetch.jsonl refine.jsonl placebo.jsonl nav.jsonl
```

The [native comparison](staged-encodings.md) also accepts `--family --detail` for per-page sizes, decoder timings and a serial estimate in Mbps. It requires the native toolchain. The Chrome runs use the staged frames directly.

## What the numbers measure

Each run primes a fresh profile with the 32 KiB dictionary via a Link header. The loopback server checks the advertised digest and both accepted codings. It forces the assigned encoding, bypassing Worker negotiation. Chrome must return the exact staged HTML and the expected encoded length for each unique, uncached response. Warmup pairs are excluded.

- **Fetch** measures from responseStart until arrayBuffer resolves, before hashing. This includes scheduling and delivery to JavaScript. The total starts immediately before fetch.
- **Navigation** measures from responseStart to domInteractive. The total and first contentful paint (FCP) start at navigation start. Only inline styles are allowed so these are isolated HTML loads.
- **Wire** in the output means responseEnd minus responseStart. Browser buffering and decoding can affect it.
- **Link** is an HTTP/1.1 connection on loopback. After flushing headers, the server releases 1,448-byte chunks at cumulative serialization deadlines. Open sends the whole body immediately. The logged pacing error measures lateness at the last write. There is no modeled RTT, loss, TLS, congestion control or competition from other assets.
- **CPU** uses Chrome DevTools renderer throttling. A JavaScript probe checks the slowdown. This does not establish a proportional slowdown for native decoding or simulate a particular phone. See [Chrome's calibration guidance](https://developer.chrome.com/docs/devtools/settings/throttling).

Four blocks shuffle CPU settings, pages and rates. Each page and rate has balanced randomized order within a block. The statistic is the median paired difference pooled across equally represented pages. The 95% intervals resample complete pairs 2,000 times within page and order. They describe these runs only. Sequential noise, multiple comparisons and the exploratory choice of finer rates limit precision. The page columns report individual medians. The placebo uses identical DCZ bytes for both arms.
