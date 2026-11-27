[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/NftArt7/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/NftArt7/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 entry

One program (`main.ts`, Node 22, built-ins only) that losslessly re-encodes
1280x720 RGBA screenshots as the smallest PNG it can.

How it works:

1. **Decode** the stored input PNG to RGBA (own decoder: all colour types
   0/2/3/4/6, all five filters, PLTE/tRNS).
2. **Colour reduction**: palette (<=256 colours, count and luminance order),
   grey / grey+alpha / RGB, or RGB/RGBA with a tRNS key for a single
   fully-transparent value. Forms are screened by real zlib size.
3. **Filter choice** per row: fixed filters, minimum-sum and
   fewest-distinct-pairs heuristics; brute force (each row's five filters
   weighed by a small deflate run) for grey forms, where it pays most.
4. **DEFLATE**: the best of zlib level 9 (three memLevel/strategy variants)
   and a from-scratch optimal-parsing encoder — lazy hash-chain LZ77 for
   Huffman costs, then a dynamic-programming optimal parse over frontier
   matches plus row-repeat candidates at multiples of the row stride
   (screenshots repeat vertically; those matches sit deep in the hash
   chain), iterated once with costs recomputed from the DP's own tokens,
   with the token stream split into 8192-token chunks each carrying its
   own dynamic Huffman block (length-limited by package-merge). The DP
   stream is verified by inflating it back before use; on any mismatch
   the zlib stream is used instead.
5. **Write** a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.

Deterministic: fixed work per image, no clock, no randomness, no network.

Practice score (kit scorer, all 8 exact / pixel-identical): **743,381** vs the house fixed-paeth baseline's 420,399 (+77%), and smaller than the kit's scale compressor on every instance. Runtime ~40 s for the set of 8 against the 60 s wall.

Built for the [png-squeeze-01-run-20261127 bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127).

## Referral

Try make.fun yourself: https://make.fun/r/7q6eysa2
