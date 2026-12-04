# Timeline instrumentation spike, 4 December 2026

Evidence for [ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md). The spike
ran outside the repository on emulators; nothing here was built from Lionscope's own sources. All numbers come
from round 2 of the spike unless marked round 1. The raw data, the scripts that produced the tables and the
probe and plugin sources that were measured are in
[data/timeline-spike-2026-12-04/](data/timeline-spike-2026-12-04/):

- `runs-api36.jsonl` and `runs-api28.jsonl`: every counted launch, with its nonce, round, position and phase
  marks.
- `stats-api36.txt` and `stats-api28.txt`: the output of `analyze.py` on those files. Running
  `python3 analyze.py runs-api36.jsonl` reproduces `stats-api36.txt` exactly (the resampling is seeded).
- `phases-api36.txt` and `phases-api28.txt`: the output of `phases.py` (where the slow "ready" runs lose
  time).
- `pkgcounts-api36.txt`: calls per package and the busiest methods per screen and variant, from
  `pkgcounts.py`. `dumps-api36-summary.jsonl` holds the per-launch dump lines it summarises (methods, calls,
  table slots and spans); the full per-method tables (678 KB) and the label tables (up to 15 MB per variant)
  are not kept, so `pkgcounts.py` cannot be rerun from this folder.
- `bench-api36.txt` and `bench-api28.txt`: per-call costs and the coarse clock's lag and tick rate
  (`bench.sh`).
- `checks-api36.txt` and `checks-api28.txt`: the ASM correctness checks.
- `dex-sizes.txt`: dex size per variant.
- `hostwatch-*.txt`: host load, other emulators and Gradle processes, sampled every 20 s (`hostwatch.sh`).
- `runs-api28-provisional.jsonl`, `stats-api28-provisional.txt` and `hostwatch-api28-provisional.txt`: an
  earlier API 28 batch that ran while two other emulators were up. Kept for the record, not used.
- `measure.py` (the interleaved launch loop) and `build-variants.sh` (the five builds and their skip lists).
- `spike-src/`: the measured recorder (`Probe.java`, `Hooks.java`) and plugin (`SpikeTracePlugin.kt`,
  `Visitors.kt`). The app, its build files and the APKs are not kept.
- `round1/`: round 1's printed results. Round 1's method was superseded (fixed launch order, a probe with two
  `nanoTime()` reads, a 64 K table that merged colliding methods); its numbers are cited only where the ADR
  says "round 1".

The server (Perfetto) spike and the runtime JVMTI agent spike were separate analyses; their notes are not part
of this folder.

## Method

- One app on a Pixel 9 AVD (API 36, arm64, host GPU) and an API 28 AVD, M4 Pro host, AGP 8.9.1, Kotlin 2.2.0:
  Retrofit 2.11 + OkHttp 4.12, Room 2.7.2, Glide 4.16 (HttpURLConnection fetcher), Compose BOM 2025.09.01,
  coroutines 1.8.1 and one third-party SDK, Contentsquare 1.13.0 (session replay, obfuscated). A local Node
  server answers item lists (40 ms) and images (20 ms).
- Five builds of the same code, installed side by side with their own application ids (`build-variants.sh`):
  - **p** plain (uninstrumented);
  - **a0** all dependencies with the agreed skip list and the recorder off;
  - **a** the same with the recorder on;
  - **e** the extended skip list, which adds `androidx.emoji2`, `androidx.compose`, `androidx.recyclerview`,
    `com.google.protobuf`, `androidx.core`, `androidx.appcompat`, `androidx.room`, `androidx.sqlite`, `okio`,
    `androidx.lifecycle` and `androidx.activity` to the agreed list;
  - **b** boundary tracing.

  The agreed list, skipped by every instrumented build, is `java.`, `javax.`, `sun.`, `kotlin.`,
  `kotlinx.coroutines.`, `androidx.compose.runtime.`, `androidx.collection.` and the probe's own package
  (`DEFAULT_SKIP` in `SpikeTracePlugin.kt`). Build **e** still traced the other `androidx` packages the app
  used, such as `androidx.fragment`, `androidx.arch.core` and `androidx.exifinterface`. Build **b** probed
  library methods that override a method of an `android.*` supertype or of `Runnable`, `Callable`, `Thread` or
  `TimerTask`; a class in a skipped package was never probed, boundary or not.

- Instrumented builds include the network hooks. The probe is the shipped design except for one point: it read
  the coarse clock in every method, while the shipped design reads `nanoTime()` in app and boundary methods.
  Exact id table, no thread check.
- Cold start after `am force-stop`. Each round launches every variant × screen once in an order shuffled per
  round (seeded); 2 warm-up rounds are discarded, then 20 rounds on API 36 and 8 on API 28. Every launch
  carries a nonce that the app logs with its marks, so a value cannot be read for another launch (the round-1
  API 28 "ready" values were the other app's stale lines).
- TotalTime is `am start -W` (to first frame). "Ready" is measured from process start
  (`Process.getStartUptimeMillis`) to: 8 Glide images shown after Retrofit → Room → RecyclerView (List), or
  the first frame with data after OkHttp → Room → LazyColumn (Compose). It includes `Application.onCreate`
  (Contentsquare starts there) and local network time.
- Statistics: median, IQR and a bootstrap 95 % interval of the median (4 000 resamples); differences and
  ratios of medians with bootstrap intervals; a two-sided permutation p-value on the difference of medians (4
  000 permutations) and a Mann-Whitney U p-value. With eight comparisons per metric, only p < 0.006 survives a
  Bonferroni correction; larger p-values below 0.05 are suggestive only.
- Host: on API 28 (`hostwatch-api28.txt`), no other emulator and no Gradle daemon ran during the counted batch
  (load 3.9–5.3). On API 36 (`hostwatch-api36.txt`), the first sample inside the counted batch shows
  `gradleProcs=3`, load 17.16 (right after the APK builds), and a second `qemu` grep entry (`-avd [^`, from
  `hostwatch.sh` itself; `devices=[emulator-5554,]`); every later sample shows only `Pixel_9` and
  `gradleProcs=0`, with a 1-minute load median of 5.4.

## Cold start and time to ready, API 36 (n = 20 per variant)

| Metric (median ms) | p plain | a0 all, off | a all, on | e extended | b boundary |
| ------------------ | ------- | ----------- | --------- | ---------- | ---------- |
| List TotalTime     | 388     | 405.5       | 398       | 402.5      | 387.5      |
| List ready         | 604     | 645.5       | 637.5     | 600        | 598        |
| Compose TotalTime  | 454     | 480         | 480       | 469.5      | 456.5      |
| Compose ready      | 641.5   | 703         | 731       | 666.5      | 633.5      |

| Change against plain (95 % CI), perm p | a0 all, recorder off           | a all, agreed skip              | e extended skip              | b boundary                   |
| -------------------------------------- | ------------------------------ | ------------------------------- | ---------------------------- | ---------------------------- |
| List TotalTime                         | +4.5 % (−1.1, +8.2), p 0.085   | +2.6 % (−3.4, +8.2), p 0.53     | +3.7 % (−3.0, +7.7), p 0.29  | −0.1 % (−4.8, +5.7), p 1.0   |
| List ready                             | +6.9 % (−3.7, +11.8), p 0.17   | +5.5 % (−0.8, +14.5), p 0.10    | −0.7 % (−6.2, +8.5), p 0.77  | −1.0 % (−8.5, +12.2), p 0.74 |
| Compose TotalTime                      | +5.7 % (+0.9, +14.3), p 0.023  | +5.7 % (+0.9, +13.7), p 0.017   | +3.4 % (−2.4, +10.0), p 0.19 | +0.6 % (−4.6, +4.2), p 0.87  |
| Compose ready                          | +9.6 % (+0.5, +16.8), p 0.0035 | +14.0 % (+7.5, +19.7), p 0.0002 | +3.9 % (−3.3, +10.1), p 0.23 | −1.2 % (−6.9, +2.3), p 0.56  |

- Between scopes: boundary against the agreed list, Compose ready −13.3 % (−17.3, −9.6), p 0.0002; Compose
  TotalTime −4.9 % (−12.5, −1.3), p 0.023. Extended against the agreed list, Compose ready −8.8 % (−14.5,
  −2.5), p 0.0007. Boundary against extended: −2.8 % to −5.0 % on Compose, p 0.06–0.27; −0.3 % to −3.7 % on
  List, p 0.22–0.88. **The data does not separate boundary from extended.**
- Recorder off against on (a0 against a): no significant difference on any metric (p 0.17–1.0). The cost of
  the agreed list sits in the injected code: dex grew from 39.4 MB to 43.4 MB (+10.2 %; extended +4.4 %,
  boundary +0.4 %), and the time from process start to `Application.onCreate` grew by 12–16 ms before any app
  code ran.
- **Resolution.** The 95 % intervals of the ratios are 9–21 points wide at n = 20 (List ready for b: −8.5 to
  +12.2, 20.7 points; Compose TotalTime for a0: 13.4 points). For the extended build the upper bound sits 4–9
  points above the median change. A real change of 5–8 % can therefore look insignificant, and the extended
  and boundary point estimates (−1 % to +4 %) are not a bound on their cost. The ADR's overhead gate uses four
  times as many runs for that reason.
- **"Ready" is not bimodal because of the probes.** The slow tail appears in every variant, plain included
  (plain List ready ranged 531–1 047 ms). Split into phases, the slowest fifth of List runs lose their time
  between setting the adapter and showing the first Glide image (median 106 ms overall, 254 ms in the slow
  runs, up to 568 ms in a plain run); Compose outliers lose it in the OkHttp phase or in process start. Round
  1's "+46 %" most likely came from four instrumented runs landing in that tail, with a fixed launch order
  (instrumented always first) and a ready mark that started at Activity construction.

## Cold start and time to ready, API 28 (n = 8 per variant)

| Metric (median ms) | p plain | a0 all, off | a all, on | e extended | b boundary |
| ------------------ | ------- | ----------- | --------- | ---------- | ---------- |
| List TotalTime     | 429.5   | 478         | 450       | 437        | 424.5      |
| List ready         | 594.5   | 614         | 605.5     | 624        | 572.5      |
| Compose TotalTime  | 477     | 514         | 511       | 493        | 486        |
| Compose ready      | 653     | 693         | 697       | 675        | 667.5      |

| Change against plain (95 % CI), perm p | a0 all, recorder off           | a all, agreed skip            | e extended skip              | b boundary                   |
| -------------------------------------- | ------------------------------ | ----------------------------- | ---------------------------- | ---------------------------- |
| List TotalTime                         | +11.3 % (−4.4, +19.4), p 0.073 | +4.8 % (−5.3, +12.9), p 0.35  | +1.7 % (−7.3, +14.1), p 0.49 | −1.2 % (−10.0, +4.3), p 0.61 |
| List ready                             | +3.3 % (−1.2, +14.1), p 0.14   | +1.9 % (−3.5, +10.9), p 0.46  | +5.0 % (−2.9, +15.6), p 0.25 | −3.7 % (−9.3, +11.5), p 0.62 |
| Compose TotalTime                      | +7.8 % (+3.7, +10.3), p 0.0057 | +7.1 % (+3.9, +8.4), p 0.0040 | +3.4 % (+0.2, +5.7), p 0.056 | +1.9 % (−4.0, +4.1), p 0.36  |
| Compose ready                          | +6.1 % (+1.2, +9.7), p 0.012   | +6.7 % (+2.4, +12.2), p 0.012 | +3.4 % (−1.2, +7.5), p 0.12  | +2.2 % (−5.5, +5.9), p 0.74  |

- The agreed list costs on Compose here too: its cold-start increase survives the correction (p 0.004), and
  recorder off (a0) costs the same (a against a0: p 0.23–0.66 on every metric).
- The extended build's Compose TotalTime change, +3.4 % (+0.2, +5.7), has an interval that excludes zero but p
  0.056, which does not survive the correction: a small cost is likely, not shown.
- Between scopes: boundary against the agreed list, Compose TotalTime −4.9 % (−9.9, −2.6), p 0.0062; Compose
  ready −4.2 % (−11.0, −1.4), p 0.0025. Extended against the agreed list, Compose TotalTime −3.5 % (−5.0,
  −0.9), p 0.024. Boundary against extended: −1.4 % and −1.1 % on Compose (p 0.28 and 0.66), −2.9 % and −8.3 %
  on List (p 0.23 and 0.12). **The data does not separate boundary from extended on API 28 either.**
- At n = 8, Compose intervals are 5–11 points wide and List intervals 14–24, so effects below about 5 % on
  Compose and 10 % on List cannot be resolved. The List screen's slow-image tail was rare in this batch (plain
  List ready 533–638 ms; `phases-api28.txt`).
- Round 1 measured TotalTime +14 % (List) and +13 % (Compose) for the agreed list on API 28. That probe read
  `nanoTime()` twice per call (130 ns per read on this image), so it overstated the shipped probe's cost.

## Calls recorded per screen (API 36, exact table, at the ready mark)

| Variant            | List calls / methods / spans ≥ 2 ms | Compose calls / methods / spans ≥ 2 ms | Third-party SDK calls (List / Compose) |
| ------------------ | ----------------------------------- | -------------------------------------- | -------------------------------------- |
| a all, agreed skip | 74 278 / 4 400 / 489                | 149 417 / 5 494 / 1 238                | 11 012 / 11 068                        |
| e extended skip    | 27 254 / 2 814 / 363                | 15 379 / 1 764 / 141                   | 11 119 / 11 068                        |
| b boundary         | 2 787 / 161 / 39                    | 1 701 / 141 / 30                       | 23 / 16                                |

- Third-party SDK calls count `com.contentsquare.*` only (its Heap module, `io.heap`, is left out).
- Busiest packages with the agreed list: `androidx.compose.ui` 97 588 calls on Compose, `com.google.protobuf`
  17 904–18 071 (used by the third-party SDK), `com.bumptech.glide` 11 758, `androidx.room.driver` 9 050,
  `androidx.recyclerview` 8 858. Round 1's per-package figures (for example `androidx.emoji2` 320 K) came from
  a 64 K table that merged colliding methods and from an unrecorded procedure; they are superseded.
- With the extended list, Contentsquare's own packages are still recorded in full (`com.contentsquare.core` 7
  920, `com.contentsquare.proto` 2 172 on List). Boundary tracing records Contentsquare's lifecycle and
  autocapture callbacks only.

## Per call (warm JIT, 2 M iterations, best of 5, emulators)

| Probe pair (ns per pair)                                   | API 36 | API 28 |
| ---------------------------------------------------------- | ------ | ------ |
| measured probe: coarse clock, exact table, no thread check | 4.6    | 4.4    |
| recorder off (one volatile read on exit)                   | 2.5    | 1.9    |
| with a main-thread split (`Thread.currentThread()`)        | 55.9   | 3.1    |
| with a main-thread shadow stack for self time              | 110.0  | 3.8    |
| round-1 clock: two `nanoTime()` reads                      | 57.7   | 258.5  |

For reference, API 36 then API 28: `nanoTime()` 25.9 and 129.5 ns, a thread check 54.2 and 0.8 ns, a plain
leaf call 2.2 and 0.8 ns, and the same leaf probed in build **a** 7.7 and 6.3 ns. `Trace.isEnabled()` took
19.3 ns on API 36. The two images disagree by 50–70× on the thread read and 5× on `nanoTime()`, so per-call
costs must be measured on physical devices before thread checks or clock choices are fixed. The shipped
design's `nanoTime()` reads in app and boundary methods add about 26 ns (API 36) or 130 ns (API 28) per call
there; at under 3 000 such calls per screen that is under 1 ms per screen.

The coarse clock's ticker reached 214 ticks per second on API 36 and 171 on API 28 (nominally 1 000; each 1 ms
sleep oversleeps). It lagged `nanoTime()` by 0.9 ms at the median, 2.9 ms at p99 and 6.6 ms at worst while
idle on API 36 (0.5, 1.1 and 4.1 ms with all cores busy), and by 3.7, 9.3 and 9.6 ms idle on API 28 (0.5, 1.1
and 10.3 ms busy). The ticker cost 0.65 % (API 36) and 1.2 % (API 28) of one core.

## Other checks

- ASM checks passed in every round-2 build on API 36 (inner catch, rethrow, `finally` overriding a return,
  synchronized methods under 4 threads, constructors with computed `super` arguments and `this(...)`, throwing
  constructors, lambdas, recursion, interface defaults, `suspend`, a monitor block, an inline function), with
  no `VerifyError` and no "failed lock verification". Round 1 passed the same on API 28.
- The OkHttp dedupe matrix held again in round 2 (each request once; 5 clients built, interceptor added to 2).
- Round 1 build times (M4 Pro, `--no-build-cache`; printed, not saved): 10–12 s for the first build after a
  parameter change (re-instruments and re-dexes every dependency) against 3.8–4.8 s; 1.1–1.2 s incremental
  either way; configuration cache reused and the transform `FROM-CACHE` on AGP 8.9.1/Gradle 8.11.1 and
  9.5.3/9.6.0. The same plugin binary worked with AGP 9.5.3. The release APK contained no probe classes.
