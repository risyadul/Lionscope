#!/usr/bin/env python3
"""Per-package call counts from the exact dump tables, joined with the build-time label files (round 1 of dumps).

usage: pkgcounts.py <dumps.jsonl> <labels dir>
"""
import collections, json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
for r in rows:
    if r["round"] != 1:
        continue
    labels = {}
    for l in open(f"{sys.argv[2]}/{r['variant']}.tsv"):
        i, lab = l.rstrip("\n").split("\t", 1)
        labels[int(i)] = lab
    by = collections.Counter(); unknown = 0; total = 0; spans = None
    top = []
    for l in r["table"].splitlines():
        f = l.split("\t")
        if f[0] == "#spans":
            spans = f[1:]; continue
        i, c = int(f[0]), int(f[1]); total += c
        lab = labels.get(i)
        if lab is None:
            unknown += c; continue
        parts = lab.split("(")[0].split(".")
        pkg = ".".join(parts[:3]) if parts[0] in ("androidx", "com", "org") else ".".join(parts[:2])
        by[pkg] += c
        top.append((c, lab))
    print(f"\n## {r['variant']} {r['screen']}: calls={total} unlabelled={unknown} spans(total, main in ring)={spans}")
    for pkg, c in by.most_common(12):
        print(f"  {c:>7}  {pkg}")
    for c, lab in sorted(top, reverse=True)[:5]:
        print(f"  top {c:>6} {lab[:110]}")
