# Probe scopes, threshold review, and overhead gate (`#84`), 6 December 2026

Verification record for [ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md)
(issue `#84`, PR 16: method-probe scopes on by default, span threshold review with `#76` physical-device data,
Decision 12 API 36 overhead gate, `boundary` scope report, and `:sample` hot-package report).

## 1. Clock split and threshold review (using `#76` physical-device data)

Based on the physical Xiaomi 12T (Android 15, API 35, `arm64-v8a`, `n = 5` rounds) numbers recorded in
[SDK recorder physical-device run (`#76`), 5 December 2026](sdk-recorder-device-run-2026-12-05.md) and the spike's
per-screen call counts in
[Timeline instrumentation spike, 4 December 2026](timeline-instrumentation-spike-2026-12-04.md):

### Settled clock and threshold assignment for `extended` and `all`

- **App/local classes, `include` packages, and boundary methods of non-skipped libraries:** `System.nanoTime()`
  (`Probe.i()` / `Probe.o(long, int)`) with the **2 ms** (`appThresholdMs`) span threshold.
- **Non-boundary external library methods in `extended` and `all`, and `deep` opted-in packages:** coarse clock
  (`Probe.ci()` / `Probe.co(long, int)`) with the **16 ms** (`deepThresholdMs`) span threshold.
- **Semantic spans:** `System.nanoTime()` with the **1 ms** (`semanticThresholdMs`) threshold.
- **Skip list precedence:** Lionscope's own SDK packages and the active scope's skip list (base skips plus
  `androidx.`, `com.google.android.material.`, `com.google.protobuf.`, and `okio.` in `extended`) always win,
  boundary methods included, unless opted into `deep` (which uses the coarse clock and never accepts Lionscope's
  own packages).
- **Cost argument:** In the spike's extended build, a single List screen triggered about 27 254 probed calls
  (15 379 on Compose). On the Xiaomi 12T, `pairNanoTime` cost `382.50 ns/op` (`376.86–386.09 ns`) versus
  `39.03 ns/op` (`38.82–42.26 ns`) for `pairCoarse` — a `9.8×` gap (and `nanoTime()` alone cost `139 ns` on the
  API 28 emulator). Running `nanoTime()` across ~27 000 library calls per screen would add ~10.4 ms/screen of
  probe-call time alone on real ARM64 hardware, whereas keeping `nanoTime()` to low-volume app and boundary methods
  (under 3 000 calls/screen, ~1.15 ms) and the coarse clock to non-boundary library methods (~24 000 calls/screen,
  ~0.94 ms) keeps total probe-call overhead near ~2.1 ms/screen.

### Threshold and coarse-clock ticker recommendation for v1

| Setting                       | Decision for v1 | Evidence from Xiaomi 12T (`#76`, API 35, `n = 5`)                                                                                                                                                                        |
| ----------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `appThresholdMs` (`nanoTime`) | Keep **2 ms**   | `pairNanoTime` `382.50 ns/op`; `nanoTime()` has sub-microsecond accuracy and stays under ~1.15 ms/screen at 3 000 app/boundary calls.                                                                                    |
| `deepThresholdMs` (coarse)    | Keep **16 ms**  | Coarse-clock lag stayed below 10 ms through `p999` (idle `p50 0.56 ms`, `p99 1.30 ms`, `max 1.65–4.07 ms`; loaded `p50 0.57 ms`, `p99 3.01 ms`, `p999 5.22 ms`, `max 3.53–13.32 ms`), leaving ~2.7 ms headroom at worst. |
| `semanticThresholdMs`         | Keep **1 ms**   | Semantic spans use `nanoTime()` and occur at coarse boundaries (HTTP, DB, inflate, images, Compose).                                                                                                                     |
| Coarse-clock ticker sleep     | Keep **1 ms**   | Matches ADR 0005 and what `#76` measured; switching to 2 ms requires a fresh physical-device lag + CPU run before claiming it. Keep `CLOCK_LOCK` to preserve the no-zero-or-stale-start guarantee across restarts.       |

- **Known cost & future tuning point:** At ~822–863 ticks/s on the Xiaomi 12T, the 1 ms `Thread.sleep` ticker
  consumed `5.54–7.10 %` of one core while idle (median `6.42 %`) and `4.54–6.32 %` under 4 busy threads (median
  `5.16 %`), higher than the spike's `0.65–1.2 %` emulator figures. The ticker runs only during the 30 s startup
  window or an active profiling session once a coarse probe executes and stops immediately when recording turns off.
  Testing a 2 ms ticker interval on physical hardware is recorded in ADR 0005 and `docs/limitations.md` as a future
  tuning option.
- **ADR lag wording clarification:** The "about 10 ms" coarse-clock lag holds through `p999` on the Xiaomi 12T
  (`5.22 ms` median, `1.94–8.83 ms` range), with loaded maxima reaching `11.84–13.32 ms` in 3 of 5 rounds (still
  under the 16 ms span threshold).

## 2. Build-time probe summary and APK/DEX sizes (`:sample`)

### Final merged tree (`origin/main` `5a34602` + `#84`, 6 December 2026)

Built with `--no-daemon --max-workers=2` under JDK 17 from `android-sdk/` (`:sample:assembleOverheadNoop :sample:assembleOverheadPlain :sample:assembleOverheadExtended -PsampleLionscopeScope=extended`) on top of `origin/main` (`5a34602`, including `#78`, `#79`, `#80`, `#81`, `#82`, `#85`, `#108`), with `overheadPlain` probe-free via `lionscope { methods { disabledVariants.add("overheadPlain") } }` and `com.google.android.material` in the default `extended` skip list:

| Build type                                             | Scope      | SDK linked        | Hook sites (classes) | Probed classes | Probed methods (precise / coarse) | APK size (bytes) | Total DEX bytes | Delta DEX vs `overheadPlain` |
| ------------------------------------------------------ | ---------- | ----------------- | -------------------: | -------------: | --------------------------------: | ---------------: | --------------: | ---------------------------: |
| `overheadNoop` (informational, not gated)              | (disabled) | `:lionscope-noop` |                0 (0) |              0 |                                 0 |       15 941 193 |      35 832 984 |         −1 628 644 (−4.35 %) |
| `overheadPlain` (`methods.disabledVariants`)           | `off`      | `:lionscope`      |             124 (76) |              0 |                                 0 |       16 645 769 |      37 461 628 |                         base |
| `overheadExtended` (`-PsampleLionscopeScope=extended`) | `extended` | `:lionscope`      |             124 (76) |          2 956 |             15 729 (623 / 15 106) |       17 449 442 |      38 184 804 |           +723 176 (+1.93 %) |

- `overheadPlain` disables method probes via `lionscope { methods { disabledVariants.add("overheadPlain") } }` (so
  it builds probe-free even without `-PsampleLionscopeProbes=false` or under `:sample:assemble`) while keeping the
  full debug SDK and all 124 semantic/library hook sites across 76 classes (`OkHttpHooks.interceptors: 1`,
  `UrlHooks.openConnection: 2`, `UrlHooks.openStream: 2`, `NavHooks.created: 1`, `RoomHooks.built: 1`,
  `SqliteHooks.*: 31`, `InflateHooks.inflate: 74`, `InflateHooks.setContentView: 8`, `ImageHooks.*: 4`) active,
  emitting `METHOD_SCOPE = "off"`, `methodScope=off` in `instrumentation-report-overheadPlain.txt`/`.json`, zero
  method probes, and no `assets/lionscope/method-labels.tsv`. `scripts/overhead/run.mjs` enforces the APK probe
  guard before installing or measuring (rejecting a `plain`/`noop` APK that contains `method-labels.tsv` or a
  candidate APK that lacks it).
- SDK baseline cost (`overheadPlain` over `overheadNoop`) is `+1 628 644 DEX bytes (+4.55 %)` and is reported
  separately as information rather than gated by the method-probe budget.
- Method-probe DEX overhead in `extended` (`overheadExtended` over `overheadPlain`, with `com.google.android.material`
  skipped) is `+723 176 DEX bytes (+1.93 %)`.
- `lionscopeCheckRelease` and `lionscopeCheckOverheadNoop` both passed.
- Top probed packages in `:sample` (`overheadExtended`, `extended` scope, from
  `instrumentation-report-overheadExtended.txt`): `io.reactivex.internal` (`6 477`), `com.bumptech.glide` (`2 513`),
  `io.reactivex` (`1 418`), `okhttp3.internal` (`1 056`), `okhttp3` (`769`), `kotlinx.serialization.internal`
  (`657`), `io.github.risyadul` (`404` precise), `coil.request` (`222`), `io.reactivex.subjects` (`203`),
  `io.reactivex.processors` (`182`), with zero `androidx.*`, `com.google.android.material.*`,
  `com.google.protobuf.*`, or `okio.*` methods probed.

### Pre-decision baseline snapshot (5 December 2026, `:lionscope-noop` baseline, before Material skip and `#80`/`#82`)

| Build type         | Scope      | SDK linked        | Scanned classes | Probed classes | Probed methods (precise / coarse) | APK size (bytes) | Total DEX bytes | Delta DEX vs `overheadPlain` |
| ------------------ | ---------- | ----------------- | --------------: | -------------: | --------------------------------: | ---------------: | --------------: | ---------------------------: |
| `overheadPlain`    | (disabled) | `:lionscope-noop` |               — |              0 |                                 0 |       15 167 637 |      33 959 184 |                         base |
| `overheadBoundary` | `boundary` | `:lionscope`      |          16 488 |          1 279 |                 3 743 (3 743 / 0) |       15 935 645 |      35 453 572 |         +1 494 388 (+4.40 %) |
| `overheadExtended` | `extended` | `:lionscope`      |          16 488 |          2 858 |           17 314 (1 186 / 16 128) |       16 619 876 |      36 065 012 |         +2 105 828 (+6.20 %) |
| `debug`            | `extended` | `:lionscope`      |          16 503 |          2 872 |           17 392 (1 259 / 16 133) |                — |               — |                            — |

- Delta DEX of `overheadExtended` over `overheadBoundary` (both linking `:lionscope`): `+611 440 bytes (+1.72 %)`.
- Skipping `com.google.android.material` removed `5 202` probed methods (`668` precise boundary + `4 534` coarse)
  that previously dominated `:sample`'s runtime call count (`99.7 %`).

## 3. API 36 overhead gate (`extended` vs `plain`) and informational `--info-noop` (`n = 80`)

### Final Decision 12 gate run (6 December 2026, `origin/main` `5a34602` + `#84`, `n = 80`)

Created a fresh temporary API 36 AVD (`lionscope_gate84_final`,
`system-images;android-36;google_apis_ps16k;arm64-v8a`, `pixel_6`, `hw.cpu.ncore=4`, `hw.ramSize=2G`,
`hw.gpu.enabled=yes`, `-gpu host`, `-no-window -no-audio -no-boot-anim -no-snapshot -wipe-data`, animations
disabled, keyguard dismissed) on console port `emulator-5570` on a quiet host (no sibling workers or Gradle
daemons running), pre-built `overheadNoop`, `overheadPlain`, and `overheadExtended` with `--no-daemon`, ran both
80-round interleaved batches back-to-back without `--skip-install` (enforcing the APK probe guard), and shut down
and deleted the AVD afterwards:

```sh
# Pre-build APKs (JDK 17, --no-daemon)
cd android-sdk && ./gradlew --console=plain --no-daemon --max-workers=2 \
  :sample:assembleOverheadNoop :sample:assembleOverheadPlain \
  :sample:assembleOverheadExtended -PsampleLionscopeScope=extended

# 1. Gated method-probe overhead benchmark (plain [SDK, probes off] vs extended)
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy NO_PROXY=127.0.0.1,localhost \
  node scripts/overhead/run.mjs \
    --serial emulator-5570 --scope extended --skip-build --gate \
    --rounds 80 --warmup 2 --seed 20261206 \
    --out "$HOME/Library/Application Support/orca/agent-session-attachments/gate-84/extended" \
    --uninstall

# 2. Informational SDK-startup comparison (noop baseline vs plain [SDK, probes off]; report-only)
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy NO_PROXY=127.0.0.1,localhost \
  node scripts/overhead/run.mjs \
    --serial emulator-5570 --info-noop --skip-build \
    --rounds 80 --warmup 2 --seed 20261206 \
    --out "$HOME/Library/Application Support/orca/agent-session-attachments/gate-84/noop" \
    --uninstall
```

#### Gated result (`extended` vs `plain` [SDK, probes off]): **PASS (exit code `0`)**

- `rows=320`, `errors=0`, `hostwatch.txt` load average `5.18–17.04` (30 samples; cooling from pre-build to ~6).
- Logcat scan across both 80-round batches for `VerifyError`, `failed lock verification`, or `FATAL EXCEPTION`:
  **`NONE`**.

| Screen / metric (`n = 80`)        | `plain` median [IQR] (ms) | `extended` median [IQR] (ms) | Diff of medians [95 % CI] |        Change [95 % CI] | perm p |  MWU p | Gate status |
| --------------------------------- | ------------------------: | ---------------------------: | ------------------------: | ----------------------: | -----: | -----: | ----------- |
| `MainActivity` `totalTime`        |       563.5 [552.0–574.3] |          560.5 [550.0–573.3] |        −3.0 [−10.0, +5.0] | −0.5 % [−1.8 %, +0.9 %] | 0.5561 | 0.6074 | **PASS**    |
| `MainActivity` `ready`            |       515.0 [506.0–529.0] |          514.5 [505.8–529.3] |         −0.5 [−9.0, +5.5] | −0.1 % [−1.7 %, +1.1 %] | 0.8850 | 0.7979 | **PASS**    |
| `ComposeShopActivity` `totalTime` |       641.0 [629.0–651.5] |          642.5 [631.0–653.5] |         +1.5 [−7.0, +6.5] | +0.2 % [−1.1 %, +1.0 %] | 0.6623 | 0.5838 | **PASS**    |
| `ComposeShopActivity` `ready`     |       595.0 [586.0–604.0] |          592.0 [585.0–610.0] |         −3.0 [−8.5, +7.0] | −0.5 % [−1.4 %, +1.2 %] | 0.4336 | 0.9768 | **PASS**    |

Every gated metric cleared ADR 0005 Decision 12 (`median < +5 %`, `95 % upper < +10 %`) with over 4.7 percentage
points of headroom on medians and over 8.7 percentage points of headroom on 95 % upper bounds.

#### Informational SDK-startup comparison (`--info-noop`: `plain` [SDK, probes off] vs `noop` [no SDK, uninstrumented]): **report-only (exit code `0`)**

- `rows=320`, `errors=0`, `hostwatch.txt` load average `5.39–10.38` (29 samples). Positive values mean the full
  debug SDK (with hooks, Compose tracer, and startup buffers, probes off) takes longer than `:lionscope-noop`.

| Screen / metric (`n = 80`)        | `noop` median [IQR] (ms) | `plain` median [IQR] (ms) | Diff of medians [95 % CI] |           Change [95 % CI] | perm p |  MWU p |
| --------------------------------- | -----------------------: | ------------------------: | ------------------------: | -------------------------: | -----: | -----: |
| `MainActivity` `totalTime`        |      512.5 [499.0–528.5] |       558.0 [548.0–577.0] |      +45.5 [+38.0, +55.5] |   +8.9 % [+7.3 %, +10.9 %] | 0.0002 | 0.0000 |
| `MainActivity` `ready`            |      467.0 [455.0–484.3] |       517.0 [507.0–528.8] |      +50.0 [+39.0, +58.0] |  +10.7 % [+8.2 %, +12.6 %] | 0.0002 | 0.0000 |
| `ComposeShopActivity` `totalTime` |      568.5 [558.0–582.0] |       637.5 [626.0–664.3] |      +69.0 [+63.0, +79.0] | +12.1 % [+11.0 %, +13.9 %] | 0.0002 | 0.0000 |
| `ComposeShopActivity` `ready`     |      523.0 [514.0–536.5] |       595.0 [583.8–616.5] |      +72.0 [+63.5, +80.0] | +13.8 % [+12.1 %, +15.4 %] | 0.0002 | 0.0000 |

- Phase medians (`phases.txt`) confirm the SDK startup cost lives primarily in `start->app0` (process init +
  `LionscopeInitializer` + startup buffers: `211 -> 239 ms` combined median on `MainActivity`, `212 -> 236 ms` on
  `ComposeShopActivity`) and Compose/hook setup (`act->composed` `161 -> 175 ms`), while method probes add zero
  statistically detectable cold-start cost (`−0.5 %` to `+0.2 %` above `plain`).

### Pre-decision busy-host diagnostic run (5 December 2026, `:lionscope-noop` baseline, before Material skip, `n = 80`)

Before the baseline and Material skip decisions, created a dedicated temporary API 36 AVD (`lionscope_gate84_a36`,
`system-images;android-36;google_apis_ps16k;arm64-v8a`, `pixel_6`, 4 cores, 3 072 MB RAM, `hw.gpu.enabled=yes`,
`-gpu host`, animations disabled) on console port `emulator-5564`, pre-built `overheadPlain` (`:lionscope-noop`),
`overheadExtended`, and `overheadBoundary` APKs beforehand, ran the Decision 12 command, and shut down and deleted
the AVD afterwards:

```sh
node scripts/overhead/run.mjs \
  --serial emulator-5564 --scope extended --skip-build \
  --rounds 80 --warmup 2 --seed 20261205 --uninstall
```

- **Outcome:** **`REVIEW` (exit code `2`)**, `rows=320`, `errors=0`, duration `17m 15s`.
- **Host contention (`hostwatch.txt`):** Concurrent Gradle builds from sibling workers kept host load averages at
  `34.54–139.11` (`gradleProcs=12..25`) throughout the 17-minute batch, inflating even `plain` cold starts from
  their quiet-host ~500 ms baseline up to `4 784 ms` (`MainActivity`) and `6 288 ms` (`ComposeShopActivity`) and
  widening 95 % bootstrap intervals to 75–85 percentage points.

| Screen / metric (`n = 80`)        | `plain` median (ms) | `extended` median (ms) | Diff of medians [95 % CI] |           Change [95 % CI] | perm p |  MWU p | Gate status |
| --------------------------------- | ------------------: | ---------------------: | ------------------------: | -------------------------: | -----: | -----: | ----------- |
| `MainActivity` `totalTime`        |               956.0 |                1 204.5 |   +248.5 [−124.0, +552.5] | +26.0 % [−11.5 %, +63.5 %] | 0.1472 | 0.0760 | REVIEW      |
| `MainActivity` `ready`            |               855.5 |                1 077.0 |   +221.5 [−103.5, +512.5] | +25.9 % [−11.1 %, +66.0 %] | 0.1372 | 0.0461 | REVIEW      |
| `ComposeShopActivity` `totalTime` |             1 291.0 |                1 288.0 |     −3.0 [−381.0, +638.0] |  −0.2 % [−26.5 %, +59.3 %] | 0.9963 | 0.4446 | REVIEW      |
| `ComposeShopActivity` `ready`     |             1 128.0 |                1 127.0 |     −1.0 [−318.5, +586.5] |  −0.1 % [−25.0 %, +59.4 %] | 0.9925 | 0.3795 | REVIEW      |

### Within-round paired phase breakdown (separating host drift, SDK init, and probes)

Because rounds ran interleaved inside the same load window, per-round paired differences (`extended[r] - plain[r]`)
and the quietest 20 rounds (by `plain.ready`) expose two structural effects that persist even on faster rounds:

| Screen / phase step                 | All 80 paired median diff (`ext - plain`) | Quietest-20 `plain` median | Quietest-20 `extended` median | Quietest-20 paired diff |
| ----------------------------------- | ----------------------------------------: | -------------------------: | ----------------------------: | ----------------------: |
| `MainActivity` `start->app0`        |                                  +59.5 ms |                   218.5 ms |                      288.5 ms |                +64.0 ms |
| `MainActivity` `app0->app1`         |                                   −1.0 ms |                     1.0 ms |                        0.0 ms |                 −1.0 ms |
| `MainActivity` `app1->act`          |                                   −1.5 ms |                    20.0 ms |                       25.0 ms |                 +5.0 ms |
| `MainActivity` `act->content`       |                                  +12.5 ms |                    60.5 ms |                       70.0 ms |                 +8.5 ms |
| `MainActivity` `content->frag`      |                                   −0.5 ms |                     3.0 ms |                        3.5 ms |                  0.0 ms |
| `MainActivity` `frag->ready`        |                                  +37.0 ms |                   184.5 ms |                      224.5 ms |                +43.0 ms |
| `ComposeShopActivity` `start->app0` |                                  +42.5 ms |                   226.0 ms |                      264.5 ms |                +39.5 ms |
| `ComposeShopActivity` `act->comp`   |                                   −5.5 ms |                   180.5 ms |                      198.5 ms |                +19.0 ms |
| `ComposeShopActivity` `comp->ready` |                                  +21.0 ms |                   151.5 ms |                      177.5 ms |                +38.0 ms |

Two concrete drivers stand out for owner review and a quiet-host rerun:

1. **`:lionscope` SDK startup vs `:lionscope-noop` in `start->app0` (+40–64 ms):** In `sample/build.gradle.kts`,
   `overheadPlain` links `:lionscope-noop` while `overheadExtended` and `overheadBoundary` link `:lionscope`.
   `LionscopeInitializer` (`LionscopeRuntime.install`, `ComposeSupport.install`, `FrameTracker`,
   `StorageInspector`, `DeviceLink`, and `TimelineRecorder`'s 30 s startup buffer allocating the ~1.8 MB
   `MethodTable` + ~1 MB snapshot arrays) all run inside `InitializationProvider.onCreate()` before
   `Application.onCreate()` (`app0`). The same `start->app0` jump appears in the `boundary` run below (which has
   zero coarse probes and 4.6× fewer probed methods).
2. **`com.google.android.material` call volume on `MainActivity` (`frag->ready` +37–43 ms):** The live session
   below recorded `39 526` probed calls in `com.google.android.material` (`99.7 %` of all probed calls in `:sample`,
   including `668` precise `nanoTime()` boundary methods) — which the session-end hot-package report immediately
   flagged as `exclude.add("com.google.android.material")`.

## 4. API 36 `boundary` scope report (with `androidx.startup.Initializer`, `n = 20`, report-only)

Per ADR 0005 ("the overhead harness reports the boundary scope's cost with it, but only the default scope is gated"):

```sh
node scripts/overhead/run.mjs \
  --serial emulator-5564 --scope boundary --skip-build \
  --rounds 20 --warmup 2 --seed 20261205 --no-gate --uninstall
```

- **Outcome:** report-only exit code `0`, `rows=80`, `errors=0`, duration `5m 23s`, host load `53.80–88.34`
  (`gradleProcs=16..23`).
- `MainActivity`: `totalTime` `1 501.5` -> `1 758.0 ms` (`+17.1 % [−14.2 %, +35.6 %]`, perm p `0.3062`), `ready`
  `1 320.0` -> `1 566.0 ms` (`+18.6 % [−7.6 %, +37.1 %]`, perm p `0.2649`); paired `start->app0` diff `+106.0 ms`.
- `ComposeShopActivity`: `totalTime` `1 813.0` -> `1 993.5 ms` (`+10.0 % [−9.7 %, +29.2 %]`, perm p `0.4114`),
  `ready` `1 680.0` -> `1 819.5 ms` (`+8.3 % [−10.7 %, +27.2 %]`, perm p `0.3437`); paired `start->app0` diff
  `+54.5 ms`.

## 5. Live API 36 `:sample` verification (`ProbeAsmChecksActivity` and session-end hot-package report)

Installed default `sample-debug.apk` (`io.github.risyadul.lionscope.sample`, default `extended` scope) on
`emulator-5564` (API 36 `arm64-v8a`):

1. **`ProbeAsmChecksActivity` (default `extended` scope):**
   ```text
   I LionscopeAsmChecks: CHECKS sdk=36 pkg=io.github.risyadul.lionscope.sample innerCatch=PASS throwsOut=PASS finallyOverride=PASS synchronized=PASS ctorSuperArgs=PASS ctorThrows=PASS lambdas=PASS recursion=PASS interfaceDefault=PASS suspend=PASS monitorBlock=PASS inlineFn=PASS labelResolver=PASS
   I LionscopeAsmChecks: DONE checks allPass=true
   ```
2. **Verified Protocol 16 profiling session (`MainActivity` -> `ComposeShopActivity`, then `stop_session`):**
   - `/api/screens/visits` recorded 3 Protocol 16 visits (`home_tab` with 27 spans, `ComposeShopActivity`, and
     `catalog` destination with 3 spans; `legacySdk: false`, `approximate: false`).
   - Verbatim session-end hot-package report captured from `adb -s emulator-5564 logcat -d -s Lionscope:V`:
     ```text
     I Lionscope: Hot-package report (session end, scope=extended, calls=39639, overhead: at least 0.16 ms at 4.06 ns/call warm-JIT lower bound):
     I Lionscope:    1. 39526 calls (99.7%, 496.7 ms) com.google.android.material [com.google.android.material:material]
     I Lionscope:    2. 106 calls (0.3%, 75.4 ms) io.github.risyadul [app]
     I Lionscope:    3. 6 calls (0.0%, 0.00 ms) io.reactivex.plugins [io.reactivex.rxjava2:rxjava]
     I Lionscope:    4. 1 calls (0.0%, 0.00 ms) io.reactivex.disposables [io.reactivex.rxjava2:rxjava]
     I Lionscope: Suggested skip entries (lionscope { methods { ... } }):
     I Lionscope:   exclude.add("com.google.android.material")
     ```
   - Logcat scan across both runs for `VerifyError`, `failed lock verification`, or `FATAL EXCEPTION`: **`NONE`**.
