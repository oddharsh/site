# Randomized dictionary coding trial

The 32 KiB integration includes this trial. Deploying that branch to the canonical site starts assignment. Shipping the delivery ledger by itself collects only observational data. To stop the trial, revert the trial commit and release through the normal pipeline. No database changes, cookies or cleanup job are required.

## Population

At build time, each page enters the manifest only after both dictionary formats have been staged against the same current family. Only the ledger's exact named pages can enter the trial. A page grouped as a generic post would mix different documents. Run `bun run perf-budget` to verify both bodies reconstruct the same HTML.

Eligible requests are direct, unconditional document GETs to a canonical URL with no query, the full current dictionary hash, and an unweighted offer of each coding. Exclude speculation, range and conditional requests, Markdown negotiation, privacy opt-outs, subresources, preview hosts and requests without the dataset binding. Normal negotiation remains in effect elsewhere.

Each eligible request gets an independent fair draw. Both arms bypass Workers Cache and mark the CDN response no-store. This isolates the comparison from replay of another reader's choice, at the cost of bypassing edge hits. Browser validators and the normal fallback chain remain intact. No second document is sent.

## Reading the results

Run `bun run delivery:report --days 30` with Account Analytics Read. Use a fixed observation window agreed before rollout. Keep the build stable where possible. The initial 30-day read should serve as a pilot to estimate traffic and variance.

1. Check assignments by page, serving version and engine for imbalance and fallback frequency. These count successful HTML responses. Compare totals with browser coverage, allowing for reloads, failed delivery, missing scripts and blocked reports. Investigate asymmetric loss before trusting timing differences.
2. Use the trial rows. The primary outcome is mean navigation time through the last document byte, adding the rounded header and download intervals. Compare assigned preferences within the same page, build, engine and device class. Failed preferences that fall back to another encoding remain in their original arm. A negative DCB minus DCZ difference favors DCB. Inspect encoded bytes and first paint as secondary outcomes. The codecs table groups by actual coding and is observational.
3. Treat results as exploratory. The approximate 95% intervals use independent-request standard errors, omitted for sampled groups or fewer than 30 observations per arm. This is a reporting floor, not a power calculation. Repeat visits can be correlated, field timings are noisy, and the intervals do not adjust for multiple comparisons. Use a fresh confirmation window for any proposed rule. An interval spanning zero leaves the latency question open.

Browser reports do not measure decoder CPU separately. Keep the native benchmarks alongside field results. No report changes preferences automatically.
