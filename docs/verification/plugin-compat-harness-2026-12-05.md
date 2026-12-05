# Bytecode-plugin compatibility harness, 5 December 2026

Verification record for [ADR 0005](../adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md#compatibility-with-other-bytecode-plugins)
(issue `#74`, baseline with `io.github.risyadul.lionscope` plugin skeleton applied and no bytecode hooks yet).

Later hook PRs (`#77` OkHttp, `#78` `HttpURLConnection`, `#82` semantic hooks, `#84` probe scopes) extend this
harness with hook-specific assertions and update this record with their results and emulator runtime checks.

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

Because the plugin skeleton (`#72`) does not register an `AsmClassVisitorFactory` yet, the TestKit harness
publishes a read-only test-only plugin (`LionscopeCompatOrderProbePlugin` / `LionscopeOrderProbeVisitorFactory`)
and applies it in Lionscope's exact apply-order slot (`lionscope-first` vs `other-first`). That records both
AGP's static `TransformClassesWithAsmTask.visitorsList` and the actual bytecode (superclasses and method call
targets) reaching Lionscope's visitor slot. Note that `LionscopeCompatOrderProbePlugin` sets
`FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS` (matching the future `#73` hook pass rather than
the `#72` skeleton, which does not set a frames mode yet).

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
7. `:app:dexBuilderDebug` -> `:app:mergeDexDebug` — D8 dexing (0 warnings across every scenario).

### Implications for upcoming hook PRs

- **PR `#78` (`HttpURLConnection` call-site hooks):**
  - Firebase Performance `2.0.2` replaces `URL.openStream()` with `FirebasePerfUrlConnection.openStream(URL)`
    (hidden in `other-first` order; the build report should detect and count this APM wrapper), while keeping
    `URL.openConnection()` and inserting `FirebasePerfUrlConnection.instrument(Object)` after it (visible in
    both orders, so PR `#78` must guard against double-wrapping Firebase Perf's instrumented connection).
  - New Relic `7.8.6` runs after `transformDebugClassesWithAsm` on AGP 8.9.1, so Lionscope's visitor always sees
    `URL.openConnection()` before New Relic rewrites it to `URLConnectionInstrumentation.openConnection`.
- **PR `#77` (`OkHttpClient.interceptors()` callee hook):** Firebase Performance rewrites call sites
  (`FirebasePerfOkHttpClient.execute`), Sentry injects `SentryOkHttpInterceptor` inside `OkHttpClient.Builder`,
  and New Relic rewrites `OkHttpClient.Builder.build()`/`newCall()` in `ScopedArtifacts`. PR `#77` adds
  interceptor-order and dedupe assertions to the Sentry, Firebase Performance, and New Relic rows.
- **PR `#83`/`#84` (Method probes + Hilt):** In `other-first` order, ASM `visit(..., superName, ...)` on
  `@AndroidEntryPoint` Activities/Fragments already receives `Hilt_*` as `superName`.

## TestKit matrix results (14/14 passed)

Command:

```sh
cd android-sdk
LIONSCOPE_TESTKIT_DIR="$HOME/.gradle/lionscope-testkit" ./gradlew :lionscope-gradle-plugin:compatTest --rerun-tasks
```

Outcome: **BUILD SUCCESSFUL** in 7m 21s (14 passed, 0 failed, 0 D8 warnings, 0 upload tasks executed).

| Scenario                          | Apply order       | Duration | DEX files | D8 warnings | Recorded AGP `visitorsList` (in order)                                                                                     | Verified third-party transform in DEX                                             |
| --------------------------------- | ----------------- | -------: | --------: | ----------: | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Firebase Performance              | `lionscope-first` |   51.5 s |         4 |           0 | `LionscopeOrderProbe`, `FirebasePerfClassVisitorFactory`                                                                   | `FirebasePerfUrlConnection`, `FirebasePerfOkHttpClient`                           |
| Firebase Performance              | `other-first`     |    6.6 s |         4 |           0 | `FirebasePerfClassVisitorFactory`, `LionscopeOrderProbe`                                                                   | `FirebasePerfUrlConnection`, `FirebasePerfOkHttpClient`                           |
| Sentry                            | `lionscope-first` |   18.2 s |         4 |           0 | `LionscopeOrderProbe`, `SentrySdkOptimization`, `SpanAdding`                                                               | `io.sentry.*` bytecode hooks                                                      |
| Sentry                            | `other-first`     |    3.6 s |         4 |           0 | `SentrySdkOptimization`, `SpanAdding`, `LionscopeOrderProbe`                                                               | `io.sentry.*` bytecode hooks                                                      |
| Hilt                              | `lionscope-first` |   31.0 s |         5 |           0 | `LionscopeOrderProbe`, `AndroidEntryPointClassVisitor$Factory`                                                             | `CompatHiltActivity` / `Fragment` super -> `Hilt_*`                               |
| Hilt                              | `other-first`     |    4.5 s |         5 |           0 | `AndroidEntryPointClassVisitor$Factory`, `LionscopeOrderProbe`                                                             | `CompatHiltActivity` / `Fragment` super -> `Hilt_*`                               |
| kotlinx-serialization & Parcelize | `lionscope-first` |   11.2 s |         3 |           0 | `LionscopeOrderProbe` (compiler plugins run in `compileDebugKotlin`)                                                       | `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`        |
| kotlinx-serialization & Parcelize | `other-first`     |    2.7 s |         3 |           0 | `LionscopeOrderProbe` (compiler plugins run in `compileDebugKotlin`)                                                       | `CompatSerializablePayload$$serializer`, `CompatParcelablePayload$Creator`        |
| JaCoCo                            | `lionscope-first` |   22.7 s |         3 |           0 | `LionscopeOrderProbe` (`jacocoDebug` runs after ASM)                                                                       | `CompatNetworkFixtures.$jacocoInit`                                               |
| JaCoCo                            | `other-first`     |    2.0 s |         3 |           0 | `LionscopeOrderProbe` (`jacocoDebug` runs after ASM)                                                                       | `CompatNetworkFixtures.$jacocoInit`                                               |
| New Relic APM                     | `lionscope-first` |   25.1 s |         1 |           0 | `LionscopeOrderProbe` (`newrelicTransformClassesForDebug` runs after ASM)                                                  | `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLiteInstrumentation` |
| New Relic APM                     | `other-first`     |   17.0 s |         1 |           0 | `LionscopeOrderProbe` (`newrelicTransformClassesForDebug` runs after ASM)                                                  | `URLConnectionInstrumentation`, `OkHttp3Instrumentation`, `SQLiteInstrumentation` |
| All 6 plugins together            | `lionscope-first` |  128.8 s |         2 |           0 | `LionscopeOrderProbe`, `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt` (+ New Relic ScopedArtifacts, JaCoCo) | All 6 transforms verified in DEX                                                  |
| All 6 plugins together            | `other-first`     |  107.8 s |         2 |           0 | `FirebasePerf`, `SentrySdkOptimization`, `SpanAdding`, `Hilt`, `LionscopeOrderProbe` (+ New Relic ScopedArtifacts, JaCoCo) | All 6 transforms verified in DEX                                                  |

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
- **`:sample` all 6 plugins (`lionscope-first`):** PASS in 5m 30s (0 D8 warnings; `:sample:lionscopeCompatRecordVisitors`
  recorded `FirebasePerfClassVisitorFactory`, `SentrySdkOptimizationClassVisitorFactory`,
  `SpanAddingClassVisitorFactory`, `AndroidEntryPointClassVisitor$Factory`, followed by
  `:sample:newrelicTransformClassesForDebug` and `:sample:jacocoDebug`).
- **`:sample` all 6 plugins (`other-first`):** PASS in 2 s incremental (same AGP visitor list since the plugin
  skeleton registers no ASM visitor yet; once `#73` adds Lionscope's visitor, `lionscope-first` and `other-first`
  will show Lionscope at index 0 vs last).
- **Classpath note observed in `:sample`:** Because `:lionscope` declares `androidx.fragment`, `androidx.compose.ui`,
  and `androidx.navigation` as `compileOnly`, AGP printed an informational ASM frame-resolution notice when
  third-party `InstrumentationScope.ALL` visitors transformed `:lionscope` subproject classes; D8 dexing still
  succeeded cleanly. Worth watching when `#73` adds Lionscope's own `AsmClassVisitorFactory` (which excludes
  Lionscope's own packages in `isInstrumentable`).
- **Hilt subproject note:** Loading `hilt-android-gradle-plugin` in `:sample`'s `buildscript` alongside AGP in
  the root `buildscript` requires `com.squareup:javapoet:1.13.0` on the root buildscript classpath when `hilt`
  compat mode is enabled (`android-sdk/build.gradle.kts` adds it conditionally only when `sampleCompatPlugins`
  includes `hilt` or `all`).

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
