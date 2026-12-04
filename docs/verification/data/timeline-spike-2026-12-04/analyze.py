#!/usr/bin/env python3
"""Statistics for the round-2 runs (pure Python, seeded).

Per variant: n, median, IQR, bootstrap 95% interval of the median.
Per comparison: difference and ratio of medians with bootstrap 95% intervals, a two-sided permutation p-value for
the difference of medians, and a Mann-Whitney U p-value (normal approximation with tie correction).

usage: analyze.py <runs.jsonl>... [--metrics totalTime,ready]
"""
import json
import math
import random
import statistics
import sys
from collections import defaultdict

B = 4000
PERM = 4000
VARIANTS = ["p", "a0", "a", "e", "b"]
NAMES = {"p": "plain", "a0": "all deps, recorder off", "a": "all deps, agreed skip", "e": "all deps, extended skip",
         "b": "boundary"}
PAIRS = [("a0", "p"), ("a", "p"), ("e", "p"), ("b", "p"), ("a", "a0"), ("b", "a"), ("b", "e"), ("e", "a")]


def q(xs, p):
    s = sorted(xs)
    k = (len(s) - 1) * p
    f = math.floor(k)
    c = min(f + 1, len(s) - 1)
    return s[f] + (s[c] - s[f]) * (k - f)


def boot_median(xs, rng):
    meds = sorted(statistics.median(rng.choices(xs, k=len(xs))) for _ in range(B))
    return meds[int(0.025 * B)], meds[int(0.975 * B) - 1]


def boot_pair(x, y, rng):
    diffs, ratios = [], []
    for _ in range(B):
        mx = statistics.median(rng.choices(x, k=len(x)))
        my = statistics.median(rng.choices(y, k=len(y)))
        diffs.append(mx - my)
        ratios.append(mx / my)
    diffs.sort(); ratios.sort()
    lo, hi = int(0.025 * B), int(0.975 * B) - 1
    return (diffs[lo], diffs[hi]), (ratios[lo], ratios[hi])


def perm_p(x, y, rng):
    obs = abs(statistics.median(x) - statistics.median(y))
    pool = x + y
    hits = 0
    for _ in range(PERM):
        rng.shuffle(pool)
        if abs(statistics.median(pool[:len(x)]) - statistics.median(pool[len(x):])) >= obs - 1e-9:
            hits += 1
    return (hits + 1) / (PERM + 1)


def mann_whitney_p(x, y):
    allv = sorted((v, i) for i, v in enumerate(x + y))
    ranks = [0.0] * len(allv)
    i = 0
    ties = 0.0
    while i < len(allv):
        j = i
        while j + 1 < len(allv) and allv[j + 1][0] == allv[i][0]:
            j += 1
        r = (i + j) / 2 + 1
        for k in range(i, j + 1):
            ranks[allv[k][1]] = r
        t = j - i + 1
        ties += t ** 3 - t
        i = j + 1
    n1, n2 = len(x), len(y)
    r1 = sum(ranks[:n1])
    u = r1 - n1 * (n1 + 1) / 2
    mu = n1 * n2 / 2
    n = n1 + n2
    sigma = math.sqrt(n1 * n2 / 12 * ((n + 1) - ties / (n * (n - 1))))
    if sigma == 0:
        return 1.0
    z = max(0.0, (abs(u - mu) - 0.5) / sigma)
    return min(1.0, max(0.0, math.erfc(z / math.sqrt(2))))


def main():
    files = [a for a in sys.argv[1:] if not a.startswith("--")]
    metrics = ["totalTime", "ready"]
    if "--metrics" in sys.argv:
        metrics = sys.argv[sys.argv.index("--metrics") + 1].split(",")
    rows = [json.loads(l) for f in files for l in open(f) if l.strip()]
    errors = [r for r in rows if "error" in r]
    rows = [r for r in rows if "error" not in r]
    print(f"rows={len(rows)} errors={len(errors)} files={files}")
    data = defaultdict(list)
    for r in rows:
        for m in metrics:
            if r.get(m) is not None:
                data[(r["sdk"], r["screen"], m, r["variant"])].append(r[m])
    rng = random.Random(20261204)
    for sdk in sorted({k[0] for k in data}):
        for screen in ["ListActivity", "ComposeActivity"]:
            for m in metrics:
                present = [v for v in VARIANTS if data.get((sdk, screen, m, v))]
                if not present:
                    continue
                print(f"\n## API {sdk} {screen} {m} (ms)")
                print("variant | n | median | IQR | 95% CI of median | min-max")
                for v in present:
                    xs = data[(sdk, screen, m, v)]
                    lo, hi = boot_median(xs, rng)
                    print(f"{v} ({NAMES[v]}) | {len(xs)} | {statistics.median(xs):.1f} | {q(xs, .25):.1f}-{q(xs, .75):.1f} | "
                          f"{lo:.1f}-{hi:.1f} | {min(xs)}-{max(xs)}")
                print("comparison | diff of medians [95% CI] | ratio [95% CI] | perm p | MWU p")
                for x, y in PAIRS:
                    if x not in present or y not in present:
                        continue
                    xs, ys = data[(sdk, screen, m, x)], data[(sdk, screen, m, y)]
                    (dlo, dhi), (rlo, rhi) = boot_pair(xs, ys, rng)
                    d = statistics.median(xs) - statistics.median(ys)
                    r = statistics.median(xs) / statistics.median(ys)
                    print(f"{x} vs {y} | {d:+.1f} [{dlo:+.1f}, {dhi:+.1f}] | {(r - 1) * 100:+.1f}% "
                          f"[{(rlo - 1) * 100:+.1f}%, {(rhi - 1) * 100:+.1f}%] | {perm_p(xs[:], ys[:], rng):.4f} | "
                          f"{mann_whitney_p(xs, ys):.4f}")


if __name__ == "__main__":
    main()
