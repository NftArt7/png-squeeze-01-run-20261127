[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/NftArt7/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/NftArt7/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 entry (v2 — faster rebuild)

One program (`main.ts`, Node 22, built-ins only) that losslessly re-encodes
1280x720 RGBA screenshots as the smallest PNG it can — rebuilt to finish
well inside the grader's 60 s wall (the first attempt timed out there).

How it works:

1. **Decode** the stored input PNG to RGBA (own decoder: all colour types
   0/2/3/4/6, all five filters, PLTE/tRNS).
2. **Colour reduction**: palette (<=256 colours, count and luminance order),
   grey / grey+alpha / RGB, or RGB/RGBA with a tRNS key for a single
   fully-transparent value. Forms are screened by real zlib size.
3. **Filter choice** per row: fixed filters, minimum-sum and
   fewest-distinct-pairs heuristics, and brute force (each row's five filters
   weighed by a small deflate run).
4. **DEFLATE**: the winner's filtered data is written with the smallest of
   five level-9 streams — one stream (default strategy), one stream
   (filtered strategy), two block-split streams (a streaming raw deflate
   that sync-flushes between fixed blocks so each block carries its own
   Huffman tree), and a from-scratch **optimal-parsing** stream: a
   cost-aware hash-chain match finder (row-repeat candidates at multiples
   of the row stride, matches scored by bits per byte under the fixed
   model), a greedy parse for the first Huffman model, then a
   dynamic-programming optimal parse, encoded as dynamic-Huffman blocks
   of 8192 tokens each (length-limited by the overflow fix). The optimal
   stream is verified by inflating it back before use; on any mismatch
   the zlib stream is used instead.
5. **Write** a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.

Deterministic: fixed work per image, no clock, no randomness, no network.

Practice score (kit scorer, all 8 exact / pixel-identical): **717,320** vs the
house fixed-paeth baseline's 420,399 (+71%), and smaller than the kit's scale
compressor on every instance. Runtime ~30 s for the set of 8 against the
60 s wall (the v1 attempt took ~40 s locally and timed out on the grader).

Built for the [png-squeeze-01-run-20261127 bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127).

## Referral

Try make.fun yourself: https://make.fun/r/7q6eysa2
