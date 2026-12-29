# Delivery ledger

Run `bun run delivery:report --days 7` with Account Analytics Read. The default window is 30 days. Empty results before deployment are expected. The queries use the existing speculation dataset, weight counts by sampling interval and leave the public speculation series separate. There is no per-visitor join.

## When to offer the dictionary

- Downloads count successful Worker responses at the current dictionary URL. Chrome 159 sends an empty destination with same-origin CORS. A manual fetch can match. Check known lengths before pricing downloads.
- Depth counts navigations in a tab. Zero means unavailable, eight includes deeper visits. External entries and gaps of 30 minutes reset the counter. Reloads and history traversals are excluded from the depth report. Missing referrers, opener copies, blocked storage and tabs can split or duplicate sequences.
- Readiness asks whether the next request advertised the current family after an offer to a tab without it. The eight-character hash prefix matches the built filename. Separate speculative requests, which may have started before the offer. A match does not prove the offer caused the download.
- Compare later eligible views per offer against the cost of acquiring the dictionary divided by expected savings per view. Count only observed network transfers when pricing documents. A cache hit can replay old response metadata. The depth table's bytes are encoded body sizes, including cached bodies.

## What to prerender

Compare requests with activated views within a source group, destination group, browser engine, serving version and trigger. The rule tag records eagerness where the browser supplies it. Missing or ambiguous labels retain only the request kind. An upgrade can issue multiple requests. Unused bytes estimate declared document bytes less activated body sizes. Missing sizes or inconsistent totals yield null. Cancellations, absent scripts, missing beacons and window boundaries can bias the estimate. Subresources are excluded.

## Which codec to prefer

Compare network navigations advertising both codings without weights and carrying the current family. Match build, destination, engine, device class and decoded size band (under 16 KiB, under 64 KiB, larger). Inspect sample counts, raw sizes, response download p75 and first contentful paint together. Paint samples can be missing. Timings are rounded milliseconds. They cannot resolve microsecond decoder costs.

This branch does not assign codecs. Main can show only DCZ until both encoders ship. A smallest-body policy also selects different documents for each codec. For causal evidence, a subsequent controlled trial must vary the coding for the same eligible documents and compare like traffic. Retain native benchmarks for CPU costs.

## Collection limits

One credentialless, referrer-free same-origin POST per instrumented document after 1.5 seconds or on pagehide, whichever comes first. Unactivated prerenders send none. Counts are best effort and spoofable. No unique tab identifier, full URL, raw dictionary digest, raw user agent or IP goes into these points. Cloudflare's request logs are separate. GPC and DNT opt out of the new measurements. Query results describe reporting browsers only.
