# makefun-diff-speed-01-run-20261126

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/mgigin/makefun-diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/mgigin/makefun-diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's own makefun-diff 1.0.0. It returns byte-identical patches for every input, but runs the whole diff — split, line interning, LIS anchors, exact Myers segments, patch rendering — in a small WebAssembly module (compiled from the AssemblyScript source in `diff.ts`, embedded in `solve.js`), so it is ~50x faster than the reference on the practice set (~31 ms vs ~1,571 ms for 4 cases) and ~3x faster than the fastest pure-JavaScript version of the same algorithm.

The algorithm is the reference's own rule: common prefix, common suffix, then Myers's greedy search with deletion preferred on a tie, no edge pruning, snake after every step. It is accelerated by LIS anchor runs over lines occurring exactly once in each text (runs of 4+ kept together); short offset-jumping groups (moved blocks) are dropped so the exact local Myers decides those regions instead. Verified byte-identical to makefun-diff 1.0.0 on the practice set, 320 self-generated cases and 23 edge cases (empty, identical, bare last line, CRLF, swaps, doublings, moved blocks, unicode, 10k-char line).

## Run it

```sh
MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=<output-dir> node main.ts
```

`main.ts` reads every case from `<input-dir>/cases.json`, answers each with `run` from `solve.js`, and writes `<output-dir>/answers.json`. Outside a container, point the two variables at the kit's practice input and an output directory. No dependencies, no network, no secrets.

---

<sub>Entered on [make.fun](https://make.fun/?ref=c6yw2yzb&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
