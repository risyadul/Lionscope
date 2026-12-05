# Overhead harness verification, 5 December 2026

Verification record for `scripts/overhead/` (issue #75, part of
[ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md)).

## 1. Spike statistics and phase parity (headless)

Headless tests under `scripts/overhead/test/` (`npm test -- --project scripts`, 34/34 passing) verify the Node
port against the recorded spike outputs in
[data/timeline-spike-2026-12-04/](data/timeline-spike-2026-12-04/):

- **`runs-api36.jsonl` against `stats-api36.txt`** (200 rows, 4 screen × metric groups, 20 variant rows, 32
  comparisons):
  - Exact match on every `n`, median, min, max, median difference, and percentage change.
  - Exact 4-decimal match on all 32 Mann-Whitney U p-values (using Cody's double-precision `erfc` and the `[0, 1]`
    clamp fix from #92).
  - All 32 permutation p-values (`PERM = 4000`) and bootstrap 95 % confidence intervals (`B = 4000`) match within
    Monte Carlo resampling error.
- **`runs-api28.jsonl` against `stats-api28.txt`** (80 rows, 4 groups, 20 variant rows, 32 comparisons): same exact
  match on all deterministic statistics and MWU p-values, and permutation/bootstrap agreement within resampling
  error.
- **`phases-api36.txt` and `phases-api28.txt`**: exact reproduction of phase step medians (`all`, `slow`, `plain`),
  max durations, sorted `ready` arrays per variant, and every flagged outlier (`> median + 150 ms`) with its
  largest phase step and `app0`.
- **Gate exit-code and CLI regression checks (Confirmed Decision 12)**:
  - Spike `a` (all deps, agreed skip) vs `p` on API 36 (`--min-samples 20`): **FAIL (exit 1)** — Compose `ready`
    95 % lower bound (`+7.0%`) exceeds `+5%`.
  - Spike `e` (extended skip) vs `p` on API 36 (`--min-samples 20`): **REVIEW (exit 2)** — Compose `ready` median
    `+3.9%` with 95 % upper bound `> +10%`, confirming why ADR 0005 requires `n = 80`.
  - Synthetic `n = 80` passing (+1.5 %), failing (+8.5 %), inconclusive/boundary (`+5.0%` median / `+10.2%` upper),
    insufficient-sample, error-count, multi-SDK `--gate` selection (defaults to gated API 36 rather than API 28),
    and API 28 default `rounds = 32` / `minSamples = 32` report-only and `--gate` cases all return the expected
    exit codes (`0`, `1`, `2`, `3`).
  - Strict CLI validation rejects blank/NaN/non-integer/out-of-range numeric options, conflicting `--dry-run` +
    non-plain `--scope` (in either order), and unsafe `--screens`/`--tag` inputs with exit `3` without invoking
    Gradle, adb, or host shell; `measure.mjs` fails fast on `am start -W` `Error:` lines and isolates nonces across
    reruns with a per-batch hex ID; `run.mjs` clears all prior artifacts before rerunning and supports `--uninstall`
    cleanup.

## 2. Sample build types

All four debuggable overhead build types in `android-sdk/sample/build.gradle.kts` built cleanly sequentially with
`--no-daemon` under JDK 17:

- `:sample:assembleOverheadPlain` (uninstrumented control linked to `:lionscope-noop`, verified clean by
  `:sample:lionscopeCheckOverheadPlain`)
- `:sample:assembleOverheadExtended -PsampleLionscopeScope=extended`
- `:sample:assembleOverheadBoundary -PsampleLionscopeScope=boundary`
- `:sample:assembleOverheadAll -PsampleLionscopeScope=all`

**Scope wiring status:** The Gradle plugin does not emit method-timing probe bytecode transformations yet, so
`overheadExtended`, `overheadBoundary`, and `overheadAll` currently produce identical method-probe bytecode and link
the `:lionscope` runtime SDK. Until the probe-injection transforms land in PR 15/16, comparing `overheadPlain`
against any candidate build type measures `:lionscope` vs `:lionscope-noop` runtime cost rather than probe-scope
overhead.

## 3. Emulator plain-against-plain dry run (`lionscope_overhead_aa_a36`, API 36)

**Verification item status:** met with pooled batches (`n = 85–86`, 343 rows, exit 0; all four 4-core batches pooled
and all five batches pooled also pass); a single uninterrupted 80-round run is pending on a quiet host.

Created a dedicated temporary API 36 AVD (`lionscope_overhead_aa_a36`,
`system-images;android-36;google_apis_ps16k;arm64-v8a`, `hw.gpu.enabled=yes`, animations disabled) and ran
`node scripts/overhead/run.mjs --serial emulator-5554 --dry-run --skip-build --uninstall --seed 20261205` (default
`n = 80`, `warmup = 2`, explicit `--seed 20261205`; harness default is `20261204`) against `sample-overheadPlain.apk`,
interleaving `plain` and `candidate` labels across `MainActivity` and `ComposeShopActivity`. The temporary AVD was
shut down and deleted (`avdmanager delete avd --name lionscope_overhead_aa_a36`) after the runs.

**Shared-host stability and manual pooling note:** No single uninterrupted 80-round `run.mjs --dry-run` invocation
completed all 80 rounds on this shared machine — concurrent worker Gradle builds repeatedly spiked host load
(`22–61`, `gradleProcs=1..8`) and caused guest `system_server` Watchdog restarts or emulator exits mid-batch. In
every interrupted batch, `run.mjs` exited with code `3` when the emulator disappeared and wrote no `gate.json`,
while every launch recorded before the emulator died succeeded with `errors=0` and 100 % nonce-matched readiness
and phase marks. The pooled gate below was therefore evaluated by hand via `analyze.mjs`'s multi-file input with
the exact unweakened Decision 12 thresholds (`--min-samples 80`, median `< +5 %`, 95 % upper `< +10 %`). All
batches passed the same explicit seed `20261205` (the harness default is `20261204`; harmless for A/A on one APK,
though distinct seeds per batch should be used if intentionally pooling batches).

### Exact pooling command and primary pooled gate result (`aa-n80` + `aa-n80-final`, `n = 85–86 >= 80`)

```bash
node scripts/overhead/analyze.mjs \
  <scratch>/aa-n80/runs.jsonl \
  <scratch>/aa-n80-final/runs.jsonl \
  --baseline plain --candidate candidate --gate --min-samples 80
```

Outcome: **PASS (exit 0)** across all four metrics (`rows=343`, `errors=0`).

| Screen / metric (`n = 85–86`)     | `plain` median (ms) | `candidate` median (ms) | Change [95 % CI]        | perm p | MWU p  | Gate status |
| --------------------------------- | ------------------- | ----------------------- | ----------------------- | ------ | ------ | ----------- |
| `MainActivity` `totalTime`        | 542.0               | 543.5                   | +0.3 % [−2.8 %, +5.0 %] | 0.9075 | 0.7178 | PASS        |
| `MainActivity` `ready`            | 484.0               | 491.0                   | +1.4 % [−2.8 %, +5.9 %] | 0.5014 | 0.8759 | PASS        |
| `ComposeShopActivity` `totalTime` | 597.0               | 595.0                   | −0.3 % [−3.6 %, +2.0 %] | 0.8128 | 0.7893 | PASS        |
| `ComposeShopActivity` `ready`     | 539.5               | 542.0                   | +0.5 % [−5.1 %, +2.9 %] | 0.8820 | 0.6464 | PASS        |

- **Phase medians (`plain` / all, `phases.mjs`):**
  - `MainActivity`: `start->app0` 212 / 213 ms, `app0->app1` 1 / 0 ms, `app1->act` 22 / 22 ms, `act->content`
    60 / 60 ms, `content->fragment` 3 / 3 ms, `fragment->ready` 188 / 187 ms.
  - `ComposeShopActivity`: `start->app0` 213 / 213 ms, `app0->app1` 1 / 1 ms, `app1->act` 14 / 14 ms,
    `act->composed` 172 / 170 ms, `composed->ready` 143 / 144 ms.

### All-batch pooling sensitivity checks (`--gate --min-samples 80`)

Pooling does not depend on selecting a subset of batches — every pooled combination passes the unweakened gate:

- **All four 4-core batches pooled (`aa-n80` + `aa-n80-final` + `aa-n80-complete` + `aa-n80-gpu`, 445 rows,
  `n = 111–112`, `errors=0`):** **PASS (exit 0)** — `MainActivity totalTime` +1.8 % [−5.2 %, +5.5 %], `ready`
  +0.8 % [−4.6 %, +7.1 %]; `ComposeShopActivity totalTime` −0.5 % [−6.1 %, +6.1 %], `ready` −1.9 %
  [−6.4 %, +5.7 %].
- **All five non-empty batches pooled (including the 2-core busy-host `REVIEW` batch `aa-n80-2core`, 619 rows,
  `n = 154–155`, `errors=0`):** **PASS (exit 0)** — `MainActivity totalTime` +0.3 % [−4.8 %, +7.7 %], `ready`
  +1.3 % [−4.5 %, +7.0 %]; `ComposeShopActivity totalTime` +0.0 % [−5.2 %, +5.7 %], `ready` +1.0 %
  [−5.2 %, +5.2 %].

### Complete inventory of `lionscope_overhead_aa_a36` A/A batches

Every batch attempted on `lionscope_overhead_aa_a36` (in chronological order; `run.mjs` exited `3` without writing
`gate.json` on each interruption):

| Batch directory   | AVD config | Counted rows (`n`) | Host load (`gradleProcs`) | How the batch ended                                                    | Standalone `analyze.mjs` outcome                                                     |
| ----------------- | ---------- | ------------------ | ------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `aa-n80`          | 4-core     | 205 (`51–52`)      | `6.65–61.35` (`1..8`)     | Interrupted at round 52 by guest `system_server` restart after load 61 | `--min-samples 51`: **PASS (exit 0)** (`−1.0%` to `+1.4%`, upper `+5.1%` to `+7.6%`) |
| `aa-n80-run2`     | 4-core     | 0 (`0`)            | —                         | Empty dir; emulator lost before round 1 completed                      | No rows recorded                                                                     |
| `aa-n80-final`    | 4-core     | 138 (`34–35`)      | `4.27–7.53` (`0`)         | Quiet-host window; emulator exited at round 35 on a load `21.99` burst | `--min-samples 34`: **PASS (exit 0)**, 2.9–4.7 pp CIs (upper `+1.6%` to `+3.3%`)     |
| `aa-n80-complete` | 4-core     | 47 (`11–12`)       | `26.62–34.62` (`4..8`)    | Emulator lost at round 12 under heavy concurrent Gradle builds         | `--min-samples 11`: **REVIEW (exit 2)** (`--min-samples 80`: FAIL insufficient `n`)  |
| `aa-n80-gpu`      | 4-core     | 55 (`13–14`)       | `27.05–33.06` (`5..7`)    | Emulator lost at round 14 under heavy concurrent Gradle builds         | `--min-samples 13`: **REVIEW (exit 2)** (`--min-samples 80`: FAIL insufficient `n`)  |
| `aa-n80-2core`    | 2-core     | 174 (`43–44`)      | `27–45` (busy host)       | Emulator exited at round 44 under concurrent Gradle builds             | `--min-samples 43`: **REVIEW (exit 2)** (medians `+0.7%` to `+3.3%`, upper `+21.1%`) |

In particular, `aa-n80-final` (the quiet-host window, `gradleProcs=0`, `load 4.27–7.53`) produced `MainActivity
totalTime` +1.4 % [−0.8 %, +3.3 %] (perm p `0.2419`), `ready` +0.4 % [−1.9 %, +2.8 %] (perm p `0.8163`),
`ComposeShopActivity totalTime` +0.4 % [−1.5 %, +1.9 %] (perm p `0.6446`), and `ready` −0.2 % [−1.3 %, +1.6 %]
(perm p `0.7131`), confirming wide headroom under the Decision 12 thresholds on an idle API 36 emulator.

### Earlier small-`n` smoke batches (`Pixel_9`, API 36)

Earlier pre-review dry runs on `Pixel_9` ran below the gate's `n = 80` sample size (`n = 20`, `n = 12`, `n = 16`,
192 counted launches total, `errors=0`) under sustained host load (`load 8.03–61.88`, `gradleProcs=2..10`) and
returned `REVIEW` (exit 2) due to small sample size combined with load-spike outliers. Those small-`n` batches
exercised the full harness pipeline (install, force-stop, nonce-tagged cold starts, phase parsing, `hostwatch.txt`,
stats/phase reports, and gate exit codes) but did not satisfy the `n = 80` dry-run requirement on their own.
