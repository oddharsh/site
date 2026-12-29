# When does a smaller dictionary pay off?

Keep the existing second-page offer for now. Test a 32 KiB dictionary first, separately from moving the download earlier. At this traffic mix it saves 9,558 bytes up front and gives back about 638 bytes per subsequent opportunity. The staged dictionary catches up after about 15 opportunities.

Run `bun run build` and `bun docs/experiments/acquisition.ts --traffic`. Omit the flag for an equal-weight offline comparison. The staged baseline on 037c122d9 includes Shave. Fresh candidates use the build's trainer on all 77 HTML pages, Brotli quality 11 and level 19 Zstandard with a round trip check. They lack precomputed Shave optimizations. The fresh 64 KiB control estimates that difference plus retraining drift.

| Raw KiB | Download B | Mean saved B per static page | Weighted saved B | Opportunities to repay |
| --- | ---: | ---: | ---: | ---: |
| 64 staged | 17,909 | 4,760 | 3,772 | 5 |
| 4 | 1,271 | 46 | 44 | 29 |
| 8 | 2,717 | 784 | 697 | 4 |
| 16 | 4,788 | 2,006 | 1,638 | 3 |
| 32 | 8,351 | 3,711 | 3,134 | 3 |
| 64 fresh | 17,986 | 4,728 | 3,759 | 5 |

The seven days ending December 28, 2026 yielded 196 sampled same-origin Chromium document requests without a usable DCZ tag under the strict user-bytes filter. 106 matched a staged page. The others count as zero savings. Weights use the sampling interval. This approximates the next navigation mix. Logs cannot establish session depth, cache residency, support in every client or whether a trigger finished in time.

## Moving acquisition to the first internal link interaction

Against the same dictionary offered on page two, an early fetch can save one more delta. An abandoned fetch costs the download. If p is the share of triggers followed by a navigation that would normally acquire the dictionary, and r is the share ready in time, expected savings are p × r × weighted savings − (1 − p) × download bytes. This assumes full downloads and identical later cache behavior.

At perfect readiness the 32 KiB candidate needs 73% conversion, compared with 83% for the staged dictionary. At half readiness those rise to 84% and 90%. Measure hover, touch and keyboard separately before shipping. Include abandoned transfers, dictionary rollover and competition with other requests. No change to browser behavior here.

## 32 KiB branch result

The branch now ships the 32 KiB candidate. The table above records the earlier build. Rerunning the script on this branch uses the new dictionary as the staged baseline. The acquisition trigger stays on the second page.

The trainer produced `5809cec9` from 77 documents. The cold download costs 8,351 bytes. A browser holding `14d6d08e` can take a 65-byte DCZ update through the existing previous-version slot. Both bodies decoded to the committed bytes. A second family roll left the hash unchanged.

The smaller dictionary increases warm transfers. Under the build's smaller-than-Brotli rule, 74 of 77 pages retained family deltas, down from 75. The additional fallback is /garage/vt-check. Across the 77 pages visited once each, the warm cost rises by 80,753 bytes including that fallback. This tradeoff depends on how many eligible documents a visitor downloads before losing or replacing the dictionary.

## Integrated 32 KiB build with both codings

After building, use `bun docs/experiments/traffic.ts` with read access to Workers Logs. The seven days ending December 28, 2026 yielded 196 same-origin Chromium document rows without a usable DCZ tag under the strict filter. Of these, 106 matched a static page. Requests marked as speculative are excluded, though none were identified in this sample. The script weights by sampling interval and treats unmatched routes as zero savings. No individual histories are reconstructed.

| Request mix | Rows | DCZ saving per request | Best available saving | Downloads to repay 8,351 B at that mean |
| --- | ---: | ---: | ---: | ---: |
| All eligible | 196 | 3,134 B | 3,382 B | 2.47 |
| Excluding three busy minutes | 19 | 2,804 B | 3,060 B | 2.73 |

The sensitivity check drops entire minutes with at least 20 weighted referrals from home to static pages. Those minutes contributed 96 of 103 such referrals, including all three to Garage. Burstiness alone cannot establish automation. Neither estimate measures how many additional requests a reader makes. With half of early downloads ready by the next request, the model above needs 83–85% conversion. Keep the offer on same-origin navigation.

The 30-day speculation ledger showed 15 activations from 20 speculations for Garage, 16/26 for home and 6/18 for Writing. These are destination totals under moderate rules. They do not measure the extra requests an eager homepage pin would trigger. Keep Garage as a test candidate. Compare activation, completed unused bytes and paint after activation by source and trigger before changing defaults.
