# Is Brotli still smaller after Shave?

The branch stages DCB only when the full response beats both DCZ and the ordinary twin. It retains DCZ for clients that only support that coding. The Worker honors the relative quality of the two dictionary codings, preferring DCB on a tie. A missing or unusable variant falls through to the next accepted coding and then the ordinary response.

See the [paired Chrome measurements](browser-codecs.md) for the bandwidth crossover with browser scheduling and streaming.

## Integrated 32 KiB build

Run `node docs/experiments/staged-encodings.ts --family` after the build to isolate the current family from older snapshots. On the 74 paired pages the complete DCB bodies totaled 470,676 bytes against 511,706 for DCZ. Three more pages had only a DCB delta. The update from the previous 64 KiB dictionary cost 54 bytes with DCB or 65 with DCZ. Local Chrome 159 registered the dictionary and decoded the homepage byte for byte.

Mean native decode across the 74 per-file medians was 42.84 µs for Brotli 1.2.1 and 19.83 µs for Zstd 1.6.0 on this Mac. Trading 554 bytes for 23 µs puts the simple serial break-even near 193 Mbps (8 × bytes / µs). At 100 Mbps that saves about 44 µs in transfer for 23 µs more decoding. Packet boundaries, overlap, CPU, asset lookups and connection state can dominate this difference. This does not establish a browser latency winner.

## Earlier 64 KiB experiment

The original experiment on 037c122d9 used Node's synchronous encoder and estimated 8.9% savings. The Bun build produced different compressed bytes. Across 1,070 pairs with both formats, actual DCB bodies including framing saved 137,417 bytes (7.1%).

| Staged updates | Pairs | DCB bytes | DCZ bytes | DCB µs | DCZ µs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pages | 466 | 1,023,983 | 1,102,093 | 17.15 | 9.45 |
| Assets including dictionary updates | 604 | 766,822 | 826,129 | 10.51 | 7.34 |

Eight updates kept only DCZ. Two more pages gained a DCB variant where DCZ lost to ordinary Brotli. On /access the response dropped from 40,455 to 38,277 bytes and on /garage/horizon from 106,009 to 103,089 bytes. The build adds 1,072 files totaling 1,932,171 bytes. A build with the cache disabled reproduced all 2,150 delta files byte for byte.

Run `bun run build` then `node docs/experiments/staged-encodings.ts` with Node 26, clang, pkg-config, libbrotlidec and libzstd. The script matches the full dictionary digest and target. The C benchmark reconstructs both responses before timing each pair. Node checks DCB-only bodies separately. Times are means across per-file medians on one Mac with other work running.

Local Chrome 159 registered the family dictionary and reconstructed the homepage from 5,673 DCB bytes, compared with 6,016 DCZ bytes. That run used the 64 KiB dictionary. Results weight each pair once and exclude mobile decode, edge pass-through, traffic mix and the latency of lookups for omitted variants.
