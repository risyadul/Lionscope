#!/usr/bin/env python3
"""Interleaved cold-start measurement for the round-2 variants.

Each round launches every (variant, screen) pair once, in an order shuffled per round (seeded), so baseline drift
spreads over all variants. Every launch carries a nonce; the app logs its phase marks with it, so a line can only be
read for the launch that wrote it.

usage: measure.py <serial> <rounds> <out.jsonl> <seed> [--dump] [--variants p,a,e,b,a0] [--warmup 2]
"""
import json
import os
import random
import re
import subprocess
import sys
import time

ADB = os.path.join(os.environ.get("ANDROID_HOME", os.path.expanduser("~/Library/Android/sdk")), "platform-tools", "adb")
SCREENS = ["ListActivity", "ComposeActivity"]


def adb(serial, *args, timeout=60):
    return subprocess.run([ADB, "-s", serial, *args], capture_output=True, text=True, timeout=timeout).stdout


def launch(serial, variant, screen, nonce, dump=False):
    pkg = f"spike.ls.{variant}"
    adb(serial, "shell", "am", "force-stop", pkg)
    time.sleep(1.0)
    adb(serial, "logcat", "-c")
    extra = ["--ez", "dump", "true"] if dump else []
    out = adb(serial, "shell", "am", "start", "-W", "-n", f"{pkg}/spike.app.{screen}", "--es", "run", nonce, *extra)
    tt = re.search(r"TotalTime: (\d+)", out)
    rec = {"variant": variant, "screen": screen, "nonce": nonce, "totalTime": int(tt.group(1)) if tt else None}
    line = None
    deadline = time.time() + 30
    while time.time() < deadline:
        log = adb(serial, "logcat", "-d", "-v", "raw", "-s", "SpikeReady:I")
        for l in log.splitlines():
            if f"run={nonce} " in l and "ready=" in l:
                line = l
        if line:
            break
        time.sleep(0.25)
    if line:
        for k, v in re.findall(r"(\w+)=(-?\d+)", line):
            rec[k] = int(v)
    else:
        rec["error"] = "no ready line"
    if dump and line:
        for _ in range(40):
            log = adb(serial, "logcat", "-d", "-v", "raw", "-s", "SpikeReady:I")
            m = [l for l in log.splitlines() if f"run={nonce} DUMP" in l]
            if m:
                rec["dump"] = m[-1].split("DUMP ", 1)[1]
                break
            time.sleep(0.25)
        rec["table"] = adb(serial, "exec-out", "run-as", pkg, "cat", f"files/probe-{nonce}.tsv")
    return rec


def main():
    serial, rounds, out, seed = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
    args = sys.argv[5:]
    dump = "--dump" in args
    variants = args[args.index("--variants") + 1].split(",") if "--variants" in args else ["p", "a", "e", "b", "a0"]
    warmup = int(args[args.index("--warmup") + 1]) if "--warmup" in args else 2
    sdk = adb(serial, "shell", "getprop", "ro.build.version.sdk").strip()
    rng = random.Random(seed)
    pairs = [(v, s) for v in variants for s in SCREENS]
    for w in range(warmup):
        for v, s in pairs:
            launch(serial, v, s, f"warm{w}-{v}-{s}")
    with open(out, "a") as f:
        for r in range(1, rounds + 1):
            order = pairs[:]
            rng.shuffle(order)
            for pos, (v, s) in enumerate(order):
                rec = launch(serial, v, s, f"r{r}-{v}-{s}-{seed}", dump=dump)
                rec.update(round=r, position=pos, sdk=sdk, seed=seed, wall=time.time())
                f.write(json.dumps(rec) + "\n")
                f.flush()
                print(r, pos, v, s, rec.get("totalTime"), rec.get("ready"), rec.get("error", ""), flush=True)


if __name__ == "__main__":
    main()
