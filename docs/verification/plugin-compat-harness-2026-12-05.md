# Bytecode-plugin compatibility harness, 5 December 2026

Verification record for [ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md#compatibility-with-other-bytecode-plugins).
Baseline (`#74`) ran with the `io.github.risyadul.lionscope` plugin skeleton before any bytecode hooks were registered;
updated for `#77` after `#73` (shared hook pass) and `#77` (`OkHttpInterceptorsHook`) activated Lionscope's real
`HookClassVisitorFactory`.

Later hook PRs (`#78` `HttpURLConnection`, `#82` semantic hooks, `#84` probe scopes) extend this harness with
hook-specific assertions and update this record with their results and emulator runtime checks.

## Environment and pinned versions

- **Toolchain:** JDK 17 (`Microsoft OpenJDK 17.0.19`), Gradle `8.11.1`, AGP `8.9.1`, Kotlin `2.2.0`
  (compiled with `languageVersion = 2.0`, `apiVersion = 2.0`, `kotlin-stdlib 2.0.21`), KSP `2.2.0-2.0.2`,
  `compileSdk = 36`.
- **Lionscope plugin:** `io.github.risyadul.lionscope` (`0.14.0`, local Plugin Portal dry-run repo in TestKit;
  `includeBuild("lionscope-gradle-plugin")` in `:sample`).
- **Single source of truth for versions:** [`android-sdk/gradle/compat-versions.properties`](../../android-sdk/gradle/compat-versions.properties):
  - **Firebase Performance Monitoring:** `com.google.gms:google-services` `4.4.4`, `com.google.firebase:perf-plugin`
    `2.0.2`, `com.google.firebase:firebase-bom` `34.19.0` (BoM `35.x` raises `firebase-perf` `minSdk` to 24;
    `34.19.0` stays compatible with `minSdk 23`).
  - **Sentry Android Gradle plugin:** `io.sentry:sentry-android-gradle-plugin` `6.28.0`, `io.sentry:sentry-android`,
    `io.sentry:sentry-okhttp`, and `io.sentry:sentry-android-sqlite` `8.67.0` (`tracingInstrumentation.enabled = true`).
  - **Hilt:** `com.google.dagger:hilt-android-gradle-plugin` / `hilt-android` / `hilt-compiler` `2.57.2` with KSP.
  - **kotlinx-serialization and Parcelize:** Kotlin `2.2.0` compiler plugins +
    `org.jetbrains.kotlinx:kotlinx-serialization-json` `1.8.1`.
  - **JaCoCo (AGP test coverage):** AGP `enableUnitTestCoverage = true` and `enableAndroidTestCoverage = true`
    on `debug`, JaCoCo tool `0.8.12`.
  - **APM plugin (New Relic Android Agent):** `com.newrelic.agent.android:agent-gradle-plugin` and `android-agent`
    `7.8.6` (chosen from ADR 0005's APM list; rewrites `URL.openConnection()`, OkHttp, SQLite, and Activity
    lifecycle). New Relic `7.6.8+` ships as an AAR declaring `minSdkVersion 24`, so scenarios containing New
    Relic build with `minSdk = 24` while all other scenarios and the default `:sample` remain at `minSdk = 23`.

### Non-routable dummy config and disabled uploads

- Dummy `google-services.json` uses `project_id = "lionscope-compat-dummy"` / `"lionscope-sample-compat-dummy"`,
  `storage_bucket = "*.invalid"`, and `current_key = "lionscope-dummy-not-a-real-api-key"` (never matches live
  API key patterns). Runtime collection is deactivated via `firebase_performance_collection_deactivated = true`.
- Sentry uses RFC 2606 non-routable DSN `https://00000000000000000000000000000000@example.invalid/0`,
  `io.sentry.auto-init = false`, `telemetry = false`, `autoInstallation.enabled = false`, and all mapping,
  symbol, source-context, and dependency-report uploads disabled.
- New Relic disables map uploads via `newrelic { uploadMapsForVariant("") }` and commits no `newrelic.properties`
  or application token.
- Every TestKit run asserts that zero upload tasks (`*uploadSentry*`, `*newrelicMapUpload*`, etc.) executed.
  `CompatHarnessUnitTest` guards these dummy-credential and upload-disabled invariants on every `:lionscope-gradle-plugin:test` run.

## AGP 8.9.1 bytecode pipeline and visitor order

In the `#74` baseline (before `#73` added `HookClassVisitorFactory` and `#77` registered the first concrete hook),
the TestKit harness published a read-only test-only plugin (`LionscopeCompatOrderProbePlugin` /
`LionscopeOrderProbeVisitorFactory`) in Lionscope's exact apply-order slot (`lionscope-first` vs `other-first`) with
`FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS`. That recorded both AGP's static
`TransformClassesWithAsmTask.visitorsList` and the actual bytecode (superclasses and method call targets) reaching
Lionscope's visitor slot. With `#73` and `#77` landed, `io.github.risyadul.lionscope` now registers its real
`HookClassVisitorFactory` directly in that slot, and `CompatHarness` verifies the apply-order position of both
`HookClassVisitorFactory` and `LionscopeOrderProbeVisitorFactory`.

Observed full debug bytecode pipeline on AGP `8.9.1`:

1. `:app:kspDebugKotlin` — KSP code generation (Hilt, Room).
2. `:app:compileDebugKotlin` — Kotlin compiler plugins (`kotlinx-serialization`, `kotlin-parcelize`).
3. `:app:compileDebugJavaWithJavac` -> `:app:hiltJavaCompileDebug`.
4. `:app:transformDebugClassesWithAsm` — AGP `AsmClassVisitorFactory` chain. **AGP appends factories to
   `visitorsList` in plugin application order and executes index 0 outermost (first) to last:**
   - In **`lionscope-first`**, index `0` (`LionscopeOrderProbeVisitorFactory`) saw original unrewritten
     `java/net/URL.openConnection()`, `java/net/URL.openStream()`, `okhttp3/Call.execute()`, and
     `CompatHiltActivity super=androidx/appcompat/app/AppCompatActivity`.
   - In **`other-first`**, Firebase Performance, Sentry, and Hilt ran before index `4`
     (`LionscopeOrderProbeVisitorFactory`), which then saw `FirebasePerfUrlConnection.instrument(Object)` after
     `URL.openConnection()`, `FirebasePerfUrlConnection.openStream(URL)` replacing `URL.openStream()`,
     `FirebasePerfOkHttpClient.execute(Call)` replacing `Call.execute()`, and
     `CompatHiltActivity super=com/example/testapp/Hilt_CompatHiltActivity`.
5. `:app:newrelicTransformClassesForDebug` — New Relic `7.8.6` uses AGP's `ScopedArtifacts`
   (`ClassTransformWrapperTask`) on AGP 8.x (its `TraceClassVisitorFactory` is wired for AGP 9+), so it **always
   runs after `transformDebugClassesWithAsm`** on AGP 8.9.1 regardless of plugin apply order. `CompatHarness`
   asserts both that `:app:newrelicTransformClassesForDebug` executes after `:app:transformDebugClassesWithAsm`
   and that the ASM observer never sees `newrelic` bytecode inside `transformDebugClassesWithAsm`.
6. `:app:jacocoDebug` — AGP JaCoCo coverage instrumentation runs after `ScopedArtifacts`, injecting
   `$jacocoInit()` into debug app classes. `CompatHarness` asserts `:app:jacocoDebug` executes after
   `:app:transformDebugClassesWithAsm` (and after `:app:newrelicTransformClassesForDebug` when New Relic is also
   active).
7. `:app:dexBuilderDebug` -> `:app:mergeDexDebug` — D8 dexing (0 unexpected D8 warnings across every scenario; the
   harness ignores only the known benign AGP 8.9.1 / Kotlin 2.2 metadata-parsing warning on `kotlin.*`,
   `kotlinx.parcelize.*`, and `kotlinx.android.*` classes from `kotlin-parcelize-runtime:2.2.0` /
   `kotlin-stdlib:2.2.0`, as documented in `CompatHarness.KNOWN_BENIGN_D8_PATTERNS` and
   `android-sdk/gradle/libs.versions.toml`).

### Implications for hook PRs

- **PR `#78` (`HttpURLConnection` call-site hooks):**
  - Firebase Performance `2.0.2` replaces `URL.openStream()` with `FirebasePerfUrlConnection.openStream(URL)`
    (hidden in `other-first` order; the build report should detect and count this APM wrapper), while keeping
    `URL.openConnection()` and inserting `FirebasePerfUrlConnection.instrument(Object)` after it (visible in
    both orders, so PR `#78` must guard against double-wrapping Firebase Perf's instrumented connection).
  - New Relic `7.8.6` runs after `transformDebugClassesWithAsm` on AGP 8.9.1, so Lionscope's visitor always sees
    `URL.openConnection()` before New Relic rewrites it to `URLConnectionInstrumentation.openConnection`.
- **PR `#77` (`OkHttpClient.interceptors()` callee hook — implemented):** Firebase Performance rewrites call sites
  (`FirebasePerfOkHttpClient.execute`), New Relic rewrites `OkHttpClient.Builder.build()`/`newCall()` in
  `ScopedArtifacts`, and Sentry Android Gradle plugin `6.28.0` instruments two distinct OkHttp sites:
  `okhttp3.OkHttpClient` (for `SentryOkHttpEventListener`) and
  `okhttp3.internal.connection.RealCall.getResponseWithInterceptorChain` (`ResponseWithInterceptorChainMethodVisitor`,
  which appends `SentryOkHttpInterceptor` **after** `client.interceptors()` returns and before
  `RetryAndFollowUpInterceptor`). Because Lionscope hooks `OkHttpClient.interceptors()`, all four coexist cleanly in
  DEX in both apply orders without double capture. When SAGP `6.28.0` auto-instruments OkHttp alongside Lionscope,
  the effective chain order is `[app..., lionscope-auto, SentryOkHttpInterceptor, RetryAndFollowUpInterceptor, ...]`:
  dedupe holds (each request is recorded once), Lionscope records requests before Sentry appends
  `sentry-trace`/`baggage`, and Lionscope mocks answer before Sentry runs. When an app instead adds
  `SentryOkHttpInterceptor` manually on `OkHttpClient.Builder`, Lionscope places `lionscope-auto` after it. PR `#77`
  attaches `CompatHookCheck` assertions to Sentry (verifying both `OkHttpClient` and the exact DEX call order inside
  `RealCall.getResponseWithInterceptorChain*`), Firebase Performance, and New Relic in both apply orders (see the
  `#77` update table below).
- **PR `#83`/`#84` (Method probes + Hilt):** In `other-first` order, ASM `visit(..., superName, ...)` on
  `@AndroidEntryPoint` Activities/Fragments already receives `Hilt_*` as `superName`.

## TestKit matrix results — `#74` baseline (14/14 passed)

Command:

```sh
cd android-sdk
LIONSCOPE_TESTKIT_DIR="$HOME/.gradle/lionscope-testkit" ./gradlew :lionscope-gradle-plugin:compatTest --rerun-tasks
```

Outcome: **BUILD SUCCESSFUL** in 7m 21s (14 passed, 0 failed, 0 unexpected D8 warnings outside the known benign
AGP 8.9.1 / Kotlin 2.2 metadata warning on `kotlin.*`, `kotlinx.parcelize.*`, and `kotlinx.android.*` classes, 0
upload tasks executed).

| Scenario                          | Apply order       | Duration | DEX files | Unexpected D8 warnings\* | Recorded AGP `visitorsList` (in order)                                                                                     | Verified third-party transform in DEX                                             |
| --------------------------------- | ----------------- | -------: | --------: | -----------------------: | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Firebase Performance              | `lionscope-first` |   51.5 s |         4 |                        0 | `LionscopeOrderProbe`, `FirebasePerfClassVisitorFactory`                                                                   | `FirebasePerfUrlConnection`, `FirebasePerfOkHttpClient`                           |
| Firebase Performance              | `other-first`     |    6.6 s |         4 |                        0 | `FirebasePerfClassVisitorFactory`, `LionscopeOrderProbe`                                                                   | `FirebasePerfUrlConnection`, `FirebasePerfOkHttpClient`                           |
| Sentry                            | `lionscope-first` |   18.2 s |         4 |                        0 | `LionscopeOrderProbe`, `SentrySdkOptimization`, `SpanAdding`                                                               | `io.sentry.*` bytecode hooks                                                      |
| Sentry                            | `other-first`     |    3.6 s |         4 |                        0 | `SentrySdkOptimization`, `SpanAdding`, `LionscopeOrderProbe`                                                               | `io.sentry.*` bytecode hooks                                                      |
| Hilt                              | `lionscope-first` |   31.0 s |         5 |                        0 | `LionscopeOrderProbe`, `AndroidEntryPointClassVisitor$Factory`                                                             | `CompatHiltActivity` / `Fragment` super -> `Hilt_*`                               |
| Hilt                              | `other-first`     |    4.5 s |         5 |                        0 | `AndroidEntryPointClassVisitor$Factory`, `LionscopeOrderProbe`                                                             | `CompatHiltActivity` / `Fragment` super -> `Hilt_*`                               |
| kotlinx-serialization & Parcelize | `lionscope-first` |   11.2 s |         3 |                        0 | `LionscopeOrderProbe` (compiler plugins run in `compileDebugKotlin`)                                                       | `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`        |
| kotlinx-serialization & Parcelize | `other-first`     |    2.7 s |         3 |                        0 | `LionscopeOrderProbe` (compiler plugins run in `compileDebugKotlin`)                                                       | `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`        |
| JaCoCo                            | `lionscope-first` |   22.7 s |         3 |                        0 | `LionscopeOrderProbe` (`jacocoDebug` runs after ASM)                                                                       | `CompatNetworkFixtures.$jacocoInit`                                               |
| JaCoCo                            | `other-first`     |    2.0 s |         3 |                        0 | `LionscopeOrderProbe` (`jacocoDebug` runs after ASM)                                                                       | `CompatNetworkFixtures.$jacocoInit`                                               |
| New Relic APM                     | `lionscope-first` |   25.1 s |         1 |                        0 | `LionscopeOrderProbe` (`newrelicTransformClassesForDebug` runs after ASM)                                                  | `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLiteInstrumentation` |
| New Relic APM                     | `other-first`     |   17.0 s |         1 |                        0 | `LionscopeOrderProbe` (`newrelicTransformClassesForDebug` runs after ASM)                                                  | `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLiteInstrumentation` |
| All 6 plugins together            | `lionscope-first` |  128.8 s |         2 |                        0 | `LionscopeOrderProbe`, `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt` (+ New Relic ScopedArtifacts, JaCoCo) | All 6 transforms verified in DEX                                                  |
| All 6 plugins together            | `other-first`     |  107.8 s |         2 |                        0 | `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt`, `LionscopeOrderProbe` (+ New Relic ScopedArtifacts, JaCoCo) | All 6 transforms verified in DEX                                                  |

## Sample app builds with all 6 plugins together

`:sample` supports opt-in **debug-only** compatibility mode via `-PsampleCompatPlugins=<all|comma-list>` and
`-PsampleCompatOrder=<lionscope-first|other-first>` (default builds remain unchanged at `minSdk 23` with zero
extra plugins or downloads). Requesting any `:sample` release task while `-PsampleCompatPlugins` is set fails fast
with an explicit error, because compat fixtures, dummy `google-services.json`, and third-party runtimes are wired
only for the debug variant. The debug compat manifest overlay is generated by `generateLionscopeCompatDebugManifest`
and registered via `variant.sources.manifests.addGeneratedManifestFile`, so running `:sample:clean` in the same
invocation preserves both `src/debug/AndroidManifest.xml` (`networkSecurityConfig`) and the compat overlay.

Commands run:

```sh
cd android-sdk
./gradlew :sample:assembleDebug :sample:lionscopeCheckRelease
./gradlew :sample:assembleDebug -PsampleCompatPlugins=all -PsampleCompatOrder=lionscope-first
./gradlew :sample:assembleDebug -PsampleCompatPlugins=all -PsampleCompatOrder=other-first
```

Results:

- **Default `:sample:assembleDebug :sample:lionscopeCheckRelease`:** PASS (0 compat plugins loaded;
  `src/debug/google-services.json` confirmed absent from `sample-debug.apk`).
- **`:sample` all 6 plugins (`lionscope-first`):** PASS in 5m 30s (0 unexpected D8 warnings — ignoring only the known
  benign AGP 8.9.1 / Kotlin 2.2 metadata warning on `kotlin.*`, `kotlinx.parcelize.*`, and `kotlinx.android.*` classes;
  `:sample:lionscopeCompatRecordVisitors` recorded `FirebasePerfClassVisitorFactory`,
  `SentrySdkOptimizationClassVisitorFactory`, `SpanAddingClassVisitorFactory`,
  `AndroidEntryPointClassVisitor$Factory`, followed by `:sample:newrelicTransformClassesForDebug` and
  `:sample:jacocoDebug`).
- **`:sample` all 6 plugins (`other-first`):** PASS in 2 s incremental (same AGP visitor list in the `#74` baseline
  before `#73`/`#77` activated `HookClassVisitorFactory`).
- **Classpath note observed in `:sample`:** Because `:lionscope` declares `androidx.fragment`, `androidx.compose.ui`,
  and `androidx.navigation` as `compileOnly`, AGP printed an informational ASM frame-resolution notice when
  third-party `InstrumentationScope.ALL` visitors transformed `:lionscope` subproject classes; D8 dexing still
  succeeded cleanly. Lionscope's own `HookClassVisitorFactory` (added in `#73` and activated in `#77`) excludes
  Lionscope's own SDK packages in `isInstrumentable`.
- **Hilt subproject note:** Loading `hilt-android-gradle-plugin` in `:sample`'s `buildscript` alongside AGP in
  the root `buildscript` requires `com.squareup:javapoet:1.13.0` on the root buildscript classpath when `hilt`
  compat mode is enabled (`android-sdk/build.gradle.kts` adds it conditionally only when `sampleCompatPlugins`
  includes `hilt` or `all`).

## Update for `#77` (OkHttp `interceptors()` hook active)

With `HookClassVisitorFactory` and `OkHttpInterceptorsHook` active in `HookRegistry.defaultRegistry()`, the Sentry
rows and all-6-plugins smoke matrix were re-run with real Lionscope bytecode transformation, including strict
per-method DEX call-order assertions on `okhttp3.internal.connection.RealCall.getResponseWithInterceptorChain$okhttp`:

Command:

```sh
cd android-sdk
LIONSCOPE_TESTKIT_DIR="$HOME/.gradle/lionscope-testkit" ./gradlew :lionscope-gradle-plugin:compatTest --tests '*Sentry*' :lionscope-gradle-plugin:compatSmokeTest --rerun
```

| Scenario               | Apply order       | Duration | DEX files | Unexpected D8 warnings\* | Recorded AGP `visitorsList` (in order)                                                                                         | Verified DEX hooks & `RealCall.getResponseWithInterceptorChain$okhttp` order                                                                               |
| ---------------------- | ----------------- | -------: | --------: | -----------------------: | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sentry                 | `lionscope-first` |   19.6 s |         5 |                        0 | `HookClassVisitorFactory`, `LionscopeOrderProbe`, `SentrySdkOptimization`, `SpanAdding`                                        | `OkHttpClient`: `OkHttpHooks.interceptors` (`: 1`), `SentryOkHttpEventListener.<init>`; `RealCall`: `interceptors` -> `SentryOkHttpInterceptor` -> `Retry` |
| Sentry                 | `other-first`     |    2.8 s |         5 |                        0 | `SentrySdkOptimization`, `SpanAdding`, `HookClassVisitorFactory`, `LionscopeOrderProbe`                                        | `OkHttpClient`: `OkHttpHooks.interceptors` (`: 1`), `SentryOkHttpEventListener.<init>`; `RealCall`: `interceptors` -> `SentryOkHttpInterceptor` -> `Retry` |
| All 6 plugins together | `lionscope-first` |   36.1 s |         2 |                        0 | `HookClassVisitorFactory`, `LionscopeOrderProbe`, `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt` (+ NR, JaCoCo) | `OkHttpClient`: `OkHttpHooks.interceptors` (`: 1`), `SentryOkHttpEventListener.<init>`; `RealCall`: `interceptors` -> `SentryOkHttpInterceptor` -> `Retry` |
| All 6 plugins together | `other-first`     |   14.2 s |         2 |                        0 | `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt`, `HookClassVisitorFactory`, `LionscopeOrderProbe` (+ NR, JaCoCo) | `OkHttpClient`: `OkHttpHooks.interceptors` (`: 1`), `SentryOkHttpEventListener.<init>`; `RealCall`: `interceptors` -> `SentryOkHttpInterceptor` -> `Retry` |

\*Excludes only the known benign AGP 8.9.1 / Kotlin 2.2 metadata warning on `kotlin.*`, `kotlinx.parcelize.*`, and
`kotlinx.android.*` classes (`CompatHarness.KNOWN_BENIGN_D8_PATTERNS`). All 4 rows verified 0 upload tasks executed.

### Emulator runtime check (`#77`, API 36)

- **Target:** headless AVD `jvmti_a36` (`sdk_gphone16k_arm64`, API 36), `:sample:assembleDebug` built with
  `io.github.risyadul.lionscope` active (`OkHttpHooks.interceptors: 1` in `instrumentation-report-debug.txt`),
  verified Protocol 16 SDK link (`network: "active"`).
- **Observed:** Triggered 3 real OkHttp calls in `NetworkActivity` (`GET /v1/items`, `POST /v1/cart`,
  `GET /v1/items/42`) against `sample-api.mjs` through bytecode-transformed `okhttp3.OkHttpClient.interceptors()`.
  All 3 completed (`200`, `201`, `200`) and were recorded exactly once each (proving ART verification and dedupe with
  `:sample`'s manual `Lionscope.okHttpInterceptor()`), with zero `VerifyError`, `Verification failed`, or
  `failed lock verification` lines in logcat. (Pure plain-`OkHttpClient` auto-capture without a manual interceptor and
  third-party `lib` attribution are verified in `OkHttpAutoCaptureTest` under both OkHttp 4.12 and OkHttp 5.4.)

## Update for `#84` (Method probes on by default: `ProbeClassVisitorFactory`)

With method probes enabled by default in `extended` scope, `io.github.risyadul.lionscope` now registers both
`HookClassVisitorFactory` and `ProbeClassVisitorFactory` in AGP's `visitorsList` and packages
`assets/lionscope/method-labels.tsv` into every instrumented debug APK. `CompatHarness` now verifies both
factories' apply-order positions, `Probe.i` / `Probe.o` invocations in DEX on `MainActivity` (and on
`CompatHiltActivity` / `CompatHiltFragment` in Hilt scenarios), and `assets/lionscope/method-labels.tsv` in the
packaged APK across all 14 matrix rows.

### Sentry `lionscope-first` local-slot finding and guard

During `#84` verification, Sentry Android Gradle plugin `6.28.0` (`ResponseWithInterceptorChainMethodVisitor`,
which instruments `okhttp3.internal.connection.RealCall.getResponseWithInterceptorChain$okhttp`) failed D8 in
`lionscope-first` apply order (`Expected object at local index 1, but was primitive long`). Inspecting Sentry's
bytecode confirmed the root cause: Sentry's `ResponseWithInterceptorChainMethodVisitor` extends ASM's
`GeneratorAdapter` (`LocalVariablesSorter`), which remaps non-parameter locals in first-seen instruction order
starting at slot 1, while `visitAddSentryInterceptor` writes `originalVisitor.visitVarInsn(ALOAD, 1)` directly. Any
upstream visitor inserting an entry `LSTORE` causes Sentry's own `GeneratorAdapter` to remap that `long` onto
slot 1.

- **Fix (Sentry conflict guard):** Per ADR 0005 Confirmed Decision 7, when `io.sentry.android.gradle` is applied in
  the project, Lionscope skips probing `RealCall.getResponseWithInterceptorChain*` while keeping
  `OkHttpInterceptorsHook` and all other probes active.
- **Hardening (`ProbeMethodAdapter`):** Independently, `ProbeMethodAdapter` was updated to allocate its
  `long startLocal` strictly above original locals via `computeNextLocalSlot(MethodNode)` instead of
  `LocalVariablesSorter`, eliminating all local-slot renumbering by Lionscope across other downstream visitors.

### Full TestKit matrix results — `#84` (14/14 passed)

Command:

```sh
cd android-sdk
LIONSCOPE_TESTKIT_DIR="$HOME/.gradle/lionscope-testkit" ./gradlew --max-workers=2 :lionscope-gradle-plugin:compatTest --rerun-tasks
```

Outcome: **BUILD SUCCESSFUL** in 5m 15s (14 passed, 0 failed, 0 unexpected D8 warnings\*, 0 upload tasks executed).

| Scenario                          | Apply order       | Duration | Unexpected D8 warnings\* | Verified Lionscope + third-party transforms in DEX                                                        |
| --------------------------------- | ----------------- | -------: | -----------------------: | --------------------------------------------------------------------------------------------------------- |
| Firebase Performance              | `lionscope-first` |   24.8 s |                        0 | `HookClassVisitorFactory`, `ProbeClassVisitorFactory`, `Probe.i/o` (`MainActivity`), `FirebasePerf*`, TSV |
| Firebase Performance              | `other-first`     |    7.5 s |                        0 | `FirebasePerf*`, `HookClassVisitorFactory`, `ProbeClassVisitorFactory`, `Probe.i/o` (`MainActivity`), TSV |
| Sentry                            | `lionscope-first` |   17.8 s |                        0 | `OkHttpHooks.interceptors`, `Probe.i/o` (`MainActivity`), `SentryOkHttpInterceptor` chain order, TSV      |
| Sentry                            | `other-first`     |    6.4 s |                        0 | `SentryOkHttpInterceptor` chain order, `OkHttpHooks.interceptors`, `Probe.i/o` (`MainActivity`), TSV      |
| Hilt                              | `lionscope-first` |   35.6 s |                        0 | `Probe.i/o` on `MainActivity`, `CompatHiltActivity`, `CompatHiltFragment` + `Hilt_*` supers, TSV          |
| Hilt                              | `other-first`     |   12.0 s |                        0 | `Hilt_*` supers + `Probe.i/o` on `MainActivity`, `CompatHiltActivity`, `CompatHiltFragment`, TSV          |
| kotlinx-serialization & Parcelize | `lionscope-first` |   30.3 s |                        0 | `Probe.i/o` (`MainActivity`), `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`  |
| kotlinx-serialization & Parcelize | `other-first`     |    5.2 s |                        0 | `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`, `Probe.i/o` (`MainActivity`)  |
| JaCoCo                            | `lionscope-first` |   53.4 s |                        0 | `Probe.i/o` (`MainActivity`), `CompatNetworkFixtures.$jacocoInit` (post-ASM), TSV                         |
| JaCoCo                            | `other-first`     |   13.8 s |                        0 | `Probe.i/o` (`MainActivity`), `CompatNetworkFixtures.$jacocoInit` (post-ASM), TSV                         |
| New Relic APM                     | `lionscope-first` |   27.5 s |                        0 | `Probe.i/o` (`MainActivity`), `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLite*`, TSV    |
| New Relic APM                     | `other-first`     |   10.1 s |                        0 | `Probe.i/o` (`MainActivity`), `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLite*`, TSV    |
| All 6 plugins together            | `lionscope-first` |   36.7 s |                        0 | `Hook` + `Probe` before Firebase/Sentry/Hilt + NR + JaCoCo; all 6 plugins + `Probe.i/o` + TSV verified    |
| All 6 plugins together            | `other-first`     |   31.1 s |                        0 | Firebase/Sentry/Hilt before `Hook` + `Probe` + NR + JaCoCo; all 6 plugins + `Probe.i/o` + TSV verified    |

### Sample app all-6-plugins builds (`#84`)

- `./gradlew --max-workers=2 :sample:assembleDebug -PsampleCompatPlugins=all -PsampleCompatOrder=lionscope-first`:
  **BUILD SUCCESSFUL** (`HookClassVisitorFactory`, `ProbeClassVisitorFactory` recorded ahead of Firebase Perf,
  Sentry, and Hilt, followed by New Relic and JaCoCo; 0 unexpected D8 warnings\*).
- `./gradlew --max-workers=2 :sample:assembleDebug -PsampleCompatPlugins=all -PsampleCompatOrder=other-first`:
  **BUILD SUCCESSFUL** (3m 4s; Firebase Perf, Sentry, and Hilt recorded ahead of `HookClassVisitorFactory` and
  `ProbeClassVisitorFactory`, followed by New Relic and JaCoCo; 0 unexpected D8 warnings\*).

## CI split and adding rows in later hook PRs

- **Required PR job (`Android SDK` in `.github/workflows/ci.yml`):** runs `:lionscope-gradle-plugin:compatSmokeTest`
  (all 6 plugins together in both apply orders, ~1m warm in TestKit) alongside the existing SDK and plugin tests.
  Job name `Android SDK` is unchanged.
- **Manual full matrix (`.github/workflows/plugin-compat.yml`, `workflow_dispatch`):** runs the full 14-row
  TestKit matrix (`:lionscope-gradle-plugin:compatTest`, ~7m) and both apply orders of `:sample:assembleDebug
-PsampleCompatPlugins=all` (~5.5m), uploading all generated visitor-order reports as workflow artifacts.
- **How later hook PRs add checks:**
  1. Attach per-plugin assertions to `CompatPluginSpec.<PLUGIN>.hookChecks()` (implementing `CompatHookCheck`)
     using `result.dex()` (`CompatDexInspector`), `result.registeredAsmVisitors()`,
     `result.runtimeProbeObservations()`, and `result.gradleResult().getOutput()`.
  2. Or add new scenario rows in `CompatScenario.fullMatrix()` / `CompatScenario.smokeMatrix()` (for example,
     custom `lionscope {}` DSL configurations or conflict opt-outs).
- **Not yet run in `#74`:** Emulator startup / `VerifyError` / lock-verification and network-dedupe runtime
  checks are deferred until hook PRs (`#77`, `#78`, `#82`, `#84`) inject Lionscope bytecode.

## `#78` (`HttpURLConnection` call-site hook) compatibility verification

Added `UrlConnectionHook` to `HookRegistry.defaultRegistry()` and attached `CompatHookCheck` assertions to
`CompatPluginSpec.FIREBASE_PERF` and `CompatPluginSpec.NEW_RELIC`, plus `openUrlConnectionWithProxy` in
`CompatNetworkFixtures`.

Command:

```sh
cd android-sdk/lionscope-gradle-plugin
LIONSCOPE_TESTKIT_DIR="$HOME/.gradle/lionscope-testkit" ../gradlew compatTest --tests '*Firebase*' --tests '*New Relic*' compatSmokeTest
```

Outcome: **BUILD SUCCESSFUL** in 1m 46s (6 passed, 0 failed, 0 D8 warnings, 0 upload tasks executed):

| Scenario                                   | Apply order       | Duration | D8 warnings | Verified `#78` hook outcome                                                                                                                                                                                                                                       |
| ------------------------------------------ | ----------------- | -------: | ----------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Firebase Performance Monitoring            | `lionscope-first` |   21.5 s |           0 | `HookClassVisitorFactory` ran at index 0; `CompatNetworkFixtures` calls `UrlHooks.openConnection`/`openStream` (no double-wrap); Firebase Perf instruments `UrlHooks.openConnection` once                                                                         |
| Firebase Performance Monitoring            | `other-first`     |    4.9 s |           0 | `FirebasePerfClassVisitorFactory` ran at index 0; `UrlConnectionHook` detected adjacent `FirebasePerfUrlConnection.instrument` and skipped rewrite (no double-wrap); `lionscopeReportDebug` listed missed `FirebasePerfUrlConnection.instrument` and `openStream` |
| New Relic Android Agent (APM)              | `lionscope-first` |   13.5 s |           0 | `CompatNetworkFixtures` calls `UrlHooks.openConnection`/`openStream` (no double-wrap); post-ASM `newrelicTransformClassesForDebug` instruments `UrlHooks.openConnection` once                                                                                     |
| New Relic Android Agent (APM)              | `other-first`     |    6.1 s |           0 | Same as `lionscope-first` on AGP 8.9.1 (New Relic runs in `ScopedArtifacts` after ASM)                                                                                                                                                                            |
| All 6 plugins together (`compatSmokeTest`) | `lionscope-first` |   41.2 s |           0 | `HookClassVisitorFactory` at index 0 before all third-party ASM visitors; clean D8 dexing                                                                                                                                                                         |
| All 6 plugins together (`compatSmokeTest`) | `other-first`     |   15.2 s |           0 | `HookClassVisitorFactory` after all third-party ASM visitors; no double-wrapping; clean D8 dexing                                                                                                                                                                 |

### Emulator runtime checks (`#78`, API 28 and API 36)

Tested on dedicated temporary `arm64-v8a` AVDs (`android-28/default/arm64-v8a` and
`android-36/google_apis_ps16k/arm64-v8a`; no API 23 system image is installed on this host, matching ADR 0005's
"when an image is available" note). Both AVDs were deleted and all emulator `adb reverse`/`forward` rules removed
after the runs.

- **Unmodified `:sample` launch & ART verification (`default`, `all/lionscope-first`, `all/other-first`) on API 28 and API 36:**
  - Every APK installed and launched `MainActivity` cleanly with `0` `VerifyError`, `0` `ClassFormatError`,
    `0` `NoSuchMethodError`, `0` `FATAL EXCEPTION`, and `0` ANRs.
  - Default `:sample` (with `UrlConnectionHook` active) logged `0` lock-verification warnings on both API 28 and
    API 36.
  - All-6-plugin APKs logged ART `failed lock verification` warnings exclusively on Google Play Services' own
    pre-obfuscated classes (`com.google.android.gms.common.api.internal.BackgroundDetector`,
    `com.google.android.gms.tasks.zz*`), confirmed identical in a `-Plionscope.enabled=false` control build (no
    Lionscope ASM visitor registered). Zero Lionscope, app, or `UrlConnectionHook`-instrumented classes failed
    lock verification.
- **Live ART `HttpURLConnection` runtime & network-dedupe check (`all/lionscope-first` and `all/other-first`) on API 28 and API 36:**
  - Executed `CompatSampleNetworkFixtures.openUrlConnection`, `openUrlStream`, `executeOkHttp`, and `executeSqlite`
    on both emulators against a local HTTP endpoint (`http://10.0.2.2:18745`) while connected to a live verified
    Protocol 16 Lionscope server session.
  - **`lionscope-first` (API 28 & API 36):** `openUrlConnection` returned `LionscopeHttpURLConnection` (`200`,
    expected JSON body); `openUrlStream` returned the expected JSON body; `executeOkHttp` returned `200`;
    `executeSqlite` returned `1`. Local server received exactly `1` hit per path and Lionscope recorded exactly
    `1` exchange for `/open-conn` and `1` for `/open-stream` (zero double-recording, zero double-wrapping).
  - **`other-first` (API 28 & API 36):** `openUrlConnection` returned Firebase Performance's
    `InstrHttpURLConnection` (`200`, expected JSON body); `openUrlStream`, `executeOkHttp`, and `executeSqlite`
    all succeeded. Lionscope recorded `0` duplicate entries for the Firebase-instrumented call sites (skipped by
    `UrlConnectionHook`'s APM lookahead and listed in `lionscopeReportDebug`).
