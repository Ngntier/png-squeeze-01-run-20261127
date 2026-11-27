# png-squeeze-01

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Ngntier/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Ngntier/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG squeezer for [make.fun](https://make.fun) — bounty
[/png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).

## What it does

`main.ts` reads 1280×720 RGBA screenshots from `/input/<id>/image.png` and
writes the smallest lossless PNG it can to `/output/<id>/image.png`, inside
one 60-second wall budget for all 8 instances, with no network and no
clock/randomness (fully deterministic: two runs are byte-identical).

How it squeezes:

- **Colour-type reduction** — per image it tries palette (≤256 colours,
  transparent entries first), grey / grey+alpha when R=G=B, and RGB / RGBA,
  keeping whichever compresses best.
- **Per-row filter choice** — fixed filters, minimum-sum, pairwise, and a
  brute-force search that picks the best filter per row by deflate cost.
- **Custom deflate** — a from-scratch optimal-parse LZ77 + dynamic-Huffman
  compressor (`deflate.mjs`): hash-chain match search with a sublen frontier,
  a dynamic-programming token parse, and per-block Huffman trees. It is
  compared against zlib level 9 (and level 9 filtered) per image and the
  smallest stream wins, so it never does worse than zlib alone.

## Run

```sh
node main.ts
```

It reads `MAKEFUN_INPUT_DIR` (default `/input`) and writes to
`MAKEFUN_OUTPUT_DIR` (default `/output`). Node 22, built-ins only, nothing
to install.

## Practice score

713,788 on the practice set (house baseline: 420,399), all 8 instances
answered and lossless, ~41 s wall for the full set.
