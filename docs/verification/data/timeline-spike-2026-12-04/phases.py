#!/usr/bin/env python3
"""Splits "ready" into phases (ms since process start) and shows where slow runs lose their time.

usage: phases.py <runs.jsonl>
"""
import json, statistics, sys
PH = {"ListActivity": ["app0", "act", "content", "net", "db", "adapter", "img1", "ready"],
      "ComposeActivity": ["app0", "act", "composed", "net", "db", "ready"]}
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
for screen, ph in PH.items():
    rs = [r for r in rows if r["screen"] == screen and "ready" in r]
    print(f"\n## {screen}: phase durations (ms), median over all variants / median of the slowest 20% by ready / plain only")
    cut = sorted(r["ready"] for r in rs)[int(len(rs) * 0.8)]
    slow = [r for r in rs if r["ready"] >= cut]
    plain = [r for r in rs if r["variant"] == "p"]
    prev = None
    for p in ph:
        def d(r): return r[p] - (r[prev] if prev else 0)
        print(f"{(prev or 'start')}->{p}: all {statistics.median(d(r) for r in rs):.0f} | slow {statistics.median(d(r) for r in slow):.0f} | plain {statistics.median(d(r) for r in plain):.0f} | max {max(d(r) for r in rs)}")
        prev = p
    print("ready values sorted per variant:")
    for v in ["p", "a0", "a", "e", "b"]:
        print(" ", v, sorted(r["ready"] for r in rs if r["variant"] == v))
    # outliers: ready more than 150 ms above the variant median
    for v in ["p", "a0", "a", "e", "b"]:
        vr = [r for r in rs if r["variant"] == v]
        m = statistics.median(r["ready"] for r in vr)
        for r in vr:
            if r["ready"] > m + 150:
                steps = {p2: r[p2] - r[p1] for p1, p2 in zip(["app0"] + ph[:-1], ph) if p1 in r and p2 in r}
                worst = max(steps, key=steps.get)
                print(f"  outlier {v} round={r['round']} ready={r['ready']} (median {m:.0f}) largest step ->{worst} {steps[worst]} ms; app0={r['app0']}")
