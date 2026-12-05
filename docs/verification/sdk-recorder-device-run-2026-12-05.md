# SDK recorder physical-device run (`#76`), 5 December 2026

Physical-device verification record for
[ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md) (`#76`, SDK recorder
microbenchmark and coarse-clock lag run). Complements the API 28, API 31, and API 36 emulator runs shipped in
PR `#104` and feeds the threshold review in PR 16 (`#84`). No thresholds are changed in this record.

## Device

- **Model:** Xiaomi 12T (`22071212AG`)
- **Android version:** Android 15 (API 35), HyperOS `OS2.0.212.0.VLQIDXM`
- **ABI / SoC:** `arm64-v8a` (`MT6895Z_B/TCZA`)
- **Build fingerprint:** `Xiaomi/plato_id/plato:15/AP3A.240905.015.A2/OS2.0.212.0.VLQIDXM:user/release-keys`

## Method

- Built `:sample:assembleDebug` from `origin/main` (`4a55b12`, which includes PR `#104`) under JDK 17 and
  installed only `io.github.risyadul.lionscope.sample` (`sample-debug.apk`).
- Ran 5 cold-start rounds of `io.github.risyadul.lionscope.sample/.RecorderBenchActivity --es mode all` over
  USB (`am force-stop` between rounds, 2 s settle pause between rounds, screen awake, no device settings
  modified).
- Each round runs:
  - Warm-JIT microbenchmark (`200 000` warmup × 2, best of 5 × `2 000 000` iterations) for `emptyLoop`,
    `nanoTime`, `currentThreadIsMain`, `traceIsEnabled`, `pairRecorderOffNano`, `pairRecorderOffCoarse`,
    `pairNanoTime`, `pairCoarse`, and `pairCoarseBg`, plus the entered-while-off sentinel check
    (`enteredWhileOffSentinel`).
  - Coarse-clock lag test (`syncSeedOk`, then 5 000 ms idle and 5 000 ms with 4 busy worker threads,
    20 000 paced samples each).
  - Logcat scan per round for `VerifyError`, `failed lock verification`, or crashes in
    `io.github.risyadul.lionscope.sample`.
- Uninstalled `io.github.risyadul.lionscope.sample` immediately after round 5 and confirmed the package was
  removed with no added port forwards/reverses or changed settings.

## Results (Xiaomi 12T, API 35, n = 5 rounds)

### Probe hot-path microbenchmark (`ns/op`)

| Metric                                                |   Median |  Min–Max spread |       R1 |       R2 |       R3 |       R4 |       R5 |
| ----------------------------------------------------- | -------: | --------------: | -------: | -------: | -------: | -------: | -------: |
| `emptyLoop`                                           |   `1.48` |     `1.41–1.49` |   `1.48` |   `1.48` |   `1.41` |   `1.49` |   `1.41` |
| `nanoTime`                                            |  `69.82` |   `69.21–69.95` |  `69.95` |  `69.82` |  `69.86` |  `69.26` |  `69.21` |
| `currentThreadIsMain`                                 | `108.22` | `105.93–108.90` | `108.71` | `108.22` | `108.90` | `105.93` | `106.40` |
| `traceIsEnabled`                                      |  `60.84` |   `57.19–65.44` |  `63.12` |  `60.84` |  `65.44` |  `57.23` |  `57.19` |
| `pairRecorderOffNano` (`Probe.i` + `Probe.o` off)     |  `14.06` |   `13.82–14.23` |  `13.82` |  `14.06` |  `13.96` |  `14.06` |  `14.23` |
| `pairRecorderOffCoarse` (`Probe.ci` + `Probe.co` off) |  `14.03` |   `13.89–14.08` |  `14.03` |  `13.89` |  `13.90` |  `14.04` |  `14.08` |
| `pairNanoTime` (`Probe.i` + `Probe.o` on)             | `382.50` | `376.86–386.09` | `381.42` | `384.08` | `382.50` | `386.09` | `376.86` |
| `pairCoarse` (`Probe.ci` + `Probe.co` on, main)       |  `39.03` |   `38.82–42.26` |  `39.10` |  `39.03` |  `38.82` |  `38.97` |  `42.26` |
| `pairCoarseBg` (`Probe.ci` + `Probe.co` on, bg)       |  `38.82` |   `38.65–42.01` |  `38.90` |  `38.82` |  `38.67` |  `38.65` |  `42.01` |

Safety checks across all 5 rounds: `enteredWhileOffSentinel=true` (5/5), `syncSeedOk=true` (5/5),
`VerifyError` / `failed lock verification` / crashes: `NONE` (5/5).

### Coarse-clock lag (5 000 ms window, 20 000 samples/round)

#### Idle

| Metric                                   |               Median |             Min–Max spread |             R1 |             R2 |             R3 |             R4 |             R5 |
| ---------------------------------------- | -------------------: | -------------------------: | -------------: | -------------: | -------------: | -------------: | -------------: |
| `ticksPerSec`                            |                `863` |                  `857–879` |          `863` |          `867` |          `860` |          `879` |          `857` |
| `tickerCpuMs` (`tickerCpuPct` of 1 core) |    `321 ms (6.42 %)` | `277–355 ms (5.54–7.10 %)` | `328 (6.56 %)` | `308 (6.16 %)` | `355 (7.10 %)` | `277 (5.54 %)` | `321 (6.42 %)` |
| `p50` lag                                |   `561 µs (0.56 ms)` |               `556–564 µs` |       `561 µs` |       `559 µs` |       `564 µs` |       `556 µs` |       `563 µs` |
| `p99` lag                                | `1 297 µs (1.30 ms)` |           `1 210–1 404 µs` |     `1 270 µs` |     `1 297 µs` |     `1 331 µs` |     `1 210 µs` |     `1 404 µs` |
| `p999` lag                               | `1 576 µs (1.58 ms)` |           `1 541–2 022 µs` |     `1 573 µs` |     `1 603 µs` |     `1 576 µs` |     `1 541 µs` |     `2 022 µs` |
| `max` lag                                | `2 377 µs (2.38 ms)` |           `1 645–4 072 µs` |     `2 377 µs` |     `2 022 µs` |     `3 039 µs` |     `1 645 µs` |     `4 072 µs` |

#### Under 4 busy threads (`load4threads`)

| Metric                                   |                 Median |             Min–Max spread |             R1 |             R2 |             R3 |             R4 |             R5 |
| ---------------------------------------- | ---------------------: | -------------------------: | -------------: | -------------: | -------------: | -------------: | -------------: |
| `ticksPerSec`                            |                  `822` |                  `767–848` |          `848` |          `822` |          `841` |          `767` |          `794` |
| `tickerCpuMs` (`tickerCpuPct` of 1 core) |      `258 ms (5.16 %)` | `227–316 ms (4.54–6.32 %)` | `282 (5.64 %)` | `258 (5.16 %)` | `229 (4.58 %)` | `227 (4.54 %)` | `316 (6.32 %)` |
| `p50` lag                                |     `573 µs (0.57 ms)` |               `564–582 µs` |       `582 µs` |       `571 µs` |       `564 µs` |       `573 µs` |       `580 µs` |
| `p99` lag                                |   `3 013 µs (3.01 ms)` |           `1 251–3 623 µs` |     `1 251 µs` |     `3 466 µs` |     `2 023 µs` |     `3 623 µs` |     `3 013 µs` |
| `p999` lag                               |   `5 220 µs (5.22 ms)` |           `1 944–8 829 µs` |     `1 944 µs` |     `8 829 µs` |     `5 207 µs` |     `6 116 µs` |     `5 220 µs` |
| `max` lag                                | `11 839 µs (11.84 ms)` |          `3 531–13 318 µs` |     `3 531 µs` |    `13 318 µs` |     `7 240 µs` |    `11 839 µs` |    `12 416 µs` |

## Comparison with emulator runs (PR `#104`)

| Metric                               | Xiaomi 12T (API 35, median / spread)          | API 36 emulator              | API 31 emulator                | API 28 emulator              |
| ------------------------------------ | --------------------------------------------- | ---------------------------- | ------------------------------ | ---------------------------- |
| `nanoTime` (`ns/op`)                 | `69.82` (`69.21–69.95`)                       | `100.32`                     | `23.42`                        | `139.05`                     |
| `currentThreadIsMain` (`ns/op`)      | `108.22` (`105.93–108.90`)                    | `76.91`                      | `0.50`                         | `0.49`                       |
| `traceIsEnabled` (`ns/op`)           | `60.84` (`57.19–65.44`)                       | `37.62`                      | `3.06`                         | n/a                          |
| `pairRecorderOffNano` (`ns/op`)      | `14.06` (`13.82–14.23`)                       | `4.15`                       | `6.43`                         | `3.35`                       |
| `pairRecorderOffCoarse` (`ns/op`)    | `14.03` (`13.89–14.08`)                       | `3.66`                       | `3.73`                         | `3.38`                       |
| `pairNanoTime` (`ns/op`)             | `382.50` (`376.86–386.09`)                    | `73.44`                      | `44.96`                        | `281.23`                     |
| `pairCoarse` (`ns/op`)               | `39.03` (`38.82–42.26`)                       | `9.15`                       | `6.12`                         | `5.05`                       |
| `pairCoarseBg` (`ns/op`)             | `38.82` (`38.65–42.01`)                       | `11.01`                      | `6.19`                         | `5.09`                       |
| Idle lag (`p50` / `p99` / `max`)     | `0.56` / `1.30` / `2.38 ms` (max `4.07 ms`)   | `0.52` / `1.99` / `5.31 ms`  | `12.37` / `39.82` / `40.81 ms` | `0.60` / `2.06` / `12.38 ms` |
| Loaded lag (`p50` / `p99` / `max`)   | `0.57` / `3.01` / `11.84 ms` (max `13.32 ms`) | `0.52` / `3.94` / `11.12 ms` | `24.16` / `40.02` / `41.88 ms` | `0.55` / `1.05` / `6.40 ms`  |
| Ticker CPU (`idle` / `load4threads`) | `6.42 %` / `5.16 %` (`4.54–7.10 %`)           | `0.24 %` / `0.28 %`          | `0.34 %` / `0.08 %`            | `3.54 %` / `0.86 %`          |

## Assessment against ADR 0005

1. **Omitting `Thread.currentThread()` on the v1 fast path — strongly supported.**
   `currentThreadIsMain` cost `108.22 ns/op` (`105.93–108.90 ns`) on the Xiaomi 12T — roughly `2.8×` the cost of
   an entire `Probe.ci()`/`Probe.co()` pair (`39.03 ns/op`). Keeping per-thread splits and shadow stacks off the
   v1 fast path avoids more than tripling deep-scope probe cost on real ARM64 hardware.
2. **Two-clock split and 2 ms (`nanoTime`) threshold — supported.**
   `pairNanoTime` (`382.50 ns/op`, `376.86–386.09 ns`) is `9.8×` slower than `pairCoarse` (`39.03 ns/op`,
   `38.82–42.26 ns`), validating the split between `nanoTime()` for low-volume app/boundary methods and the
   coarse clock for high-volume deep scopes. For app and boundary methods (< 3 000 calls per screen),
   `382.5 ns/call` is an upper bound of about 1.15 ms per screen at 3 000 calls, and `nanoTime()` has
   sub-microsecond accuracy, so the **2 ms** `nanoTime` threshold is supported.
3. **16 ms (coarse) threshold and "about 10 ms" coarse-clock claim — 16 ms threshold supported; "about 10 ms"
   lag holds through `p999` only, with two caveats for `#84`.**
   - **Lag accuracy:** Idle lag stayed tightly bounded (`p50 0.56 ms`, `p99 1.30 ms`, `max 1.65–4.07 ms`).
     Under 4 busy worker threads, lag stayed below 10 ms through `p999` (`p50 0.57 ms`; `p99 3.01 ms`, range
     `1.25–3.62 ms`; `p999 5.22 ms`, range `1.94–8.83 ms`). However, loaded maxima passed 10 ms in 3 of 5 rounds
     (`11.84`, `12.42`, and `13.32 ms`; median of maxima `11.84 ms`, up to `13.32 ms` across 100 000 samples /
     5 rounds), while staying under the **16 ms** threshold (~2.7 ms of headroom at the worst observed outlier).
   - **Ticker CPU cost caveat (does not match the ADR's 0.65–1.2 % emulator estimate):** At ~822–863 ticks/s,
     the 1 ms `Thread.sleep` ticker consumed `5.54–7.10 %` of one core while idle (median `6.42 %`) and
     `4.54–6.32 %` under load (median `5.16 %`). Because the ticker runs only during an active profiling session
     or the 30 s startup window and stops when recording turns off, it does not block `#76`, but `#84` should
     weigh whether a slightly coarser sleep interval (for example 2 ms) or threshold adjustment gives a better
     CPU-vs-precision trade-off on physical devices.
4. **ART verification on physical Android 15 (API 35) — passed.**
   Zero `VerifyError`, zero failed lock verification, and zero crashes across all 5 cold-start rounds.
