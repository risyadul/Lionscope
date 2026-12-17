# Development

```bash
npm install
npm run dev              # server (tsx watch, --dev allows the Vite origin) + Vite on http://localhost:5173
npm test                 # all unit tests (protocol, server, dashboard)
npm run test:ui          # Chromium dashboard layout contracts (install the browser below first)
npm run test:coverage
npm run typecheck
npm run lint
npm run format:check     # or `npm run format` to fix
npm run build            # production dashboard build
npm run build:cli        # the npm package in cli/ (dashboard + bundled server); `cd cli && npm pack` to try it
```

## Dashboard layout checks

Read [DESIGN.md](../DESIGN.md) before changing dashboard layout, controls or responsive behavior. Install the
test browser once after `npm ci`, then run the browser suite:

```bash
npx playwright install chromium
npm run test:ui
npm run test:ui -- --project mouse-dark --grep "row drafts"
npm run test:ui:report
```

The suite starts a separate Vite fixture server on `127.0.0.1:4178` by default and stops it afterward. Set
`LIONSCOPE_UI_TEST_PORT` to another unprivileged port (1024–65535) when running multiple worktrees at the same
time (for example `LIONSCOPE_UI_TEST_PORT=4188 npm run test:ui`). Fixtures render real dashboard components with
synthetic Storage responses and metric samples; no ADB, SDK, profiling server or private app data is needed.
They are outside the production dashboard entry point.

Six Chromium configurations cover light/dark themes, 320/430 px phones, a 768 px touch layout and 1440 px
mouse/touch layouts. Assertions measure input height, chevron inset, source hierarchy, metric containment and
mirror visibility. Panel widths are varied independently of viewport width. Screenshots support human review;
this is a geometry regression suite, not a pixel-baseline comparison. Add cases when changing a component's
layout or state contract.

The HTML report includes review screenshots; failures also retain a trace and screenshot. Artifacts stay
inside each worktree under ignored `playwright-report/` and `test-results/ui/` (no shared paths outside the
worktree). CI runs the suite and uploads these artifacts for seven days. Browser emulation checks dashboard
rendering and does not establish Android SDK/device compatibility.

## Android SDK

Android SDK (JDK 17 and the Android SDK required):

```bash
cd android-sdk
./gradlew :lionscope:test :lionscope-noop:assemble :sample:assembleDebug
./gradlew :lionscope:publishToMavenLocal :lionscope-noop:publishToMavenLocal   # same coordinates as JitPack
./gradlew :lionscope-gradle-plugin:corpusTest                                   # opt-in third-party DEX corpus check
```

`:lionscope-gradle-plugin:corpusTest` (excluded from default `:lionscope-gradle-plugin:test` and not run in CI)
instruments and dexes the sample classpath and a third-party SDK set (Firebase Analytics & Crashlytics, Google Mobile
Ads, Sentry, AppsFlyer, Braze, and Contentsquare) on both AGP 8.9.1 and AGP 9.5.3 under `methods { scope("all") }`,
asserting zero unexpected D8 warnings. Run it locally under JDK 17 whenever changing method-probe ASM rules, class
filters, or supported AGP versions.

The published version comes from the `lionscopeVersion` Gradle property (default `0.14.0`); on JitPack it is
the git tag. See [CONTRIBUTING.md](../CONTRIBUTING.md) for how to contribute.

## Overhead harness

The build-time instrumentation overhead gate from
[ADR 0005](adr/0005-record-per-screen-timelines-with-build-time-instrumentation.md#risks) lives under
`scripts/overhead/`. It drives interleaved, nonce-tagged cold starts of `android-sdk/sample` across `MainActivity`
(XML Views) and `ComposeShopActivity` (Jetpack Compose) and evaluates the gate thresholds as its exit code.

Sample build types in `android-sdk/sample/build.gradle.kts` (all debuggable, installed side-by-side via distinct
`applicationIdSuffix`es):

- `overheadPlain`: gated baseline selected in `lionscope.variants` and linked against `:lionscope`, with method
  probes disabled per-variant via `methods.disabledVariants.add("overheadPlain")` so hooks and semantic spans stay
  active while only the method-probe pass is disabled (even without `-PsampleLionscopeProbes=false` or under
  `:sample:assemble`); this isolates method-probe cost from fixed SDK startup.
- `overheadNoop`: uninstrumented control outside `lionscope.variants`, linked against `:lionscope-noop` (verified by
  `lionscopeCheckOverheadNoop`), used only for separate informational SDK startup cost reporting (`--info-noop`:
  `noop` baseline vs `plain` candidate, where positive means the full SDK costs more).
- `overheadExtended`, `overheadBoundary`, `overheadAll`: candidate build types selected in `lionscope.variants` and
  linked against `:lionscope`, passing `-PsampleLionscopeScope=extended|boundary|all` with method probes enabled.

Before installing or measuring (including under `--skip-build`), `scripts/overhead/run.mjs` verifies the APKs' ZIP
central directories: `plain` and `noop` APKs must **not** contain `assets/lionscope/method-labels.tsv`, and
`extended`/`boundary`/`all` candidate APKs **must** contain it. Gated runs forbid `--skip-install`; report-only runs
with `--skip-install` pull and verify the APKs already installed on the device via `pm path` and `adb pull` before
measuring.

Because those five build types live on `:sample`, running `:sample:assemble` builds them alongside `debug` and
`release`; CI invokes `:sample:assembleDebug` and `:sample:bundleRelease` specifically so they stay opt-in.

Run a full gate benchmark on a quiet API 36 emulator (no other emulators or Gradle builds running):

```bash
# Default: plain (SDK, probes off) vs extended, 80 interleaved rounds per screen/build on API 36 (32 report-only on API 28).
node scripts/overhead/run.mjs --serial emulator-5554 --scope extended --no-daemon --out /tmp/overhead-extended

# Informational SDK-startup comparison (noop baseline vs plain [SDK, probes off]; positive = full SDK costs more; never gates).
node scripts/overhead/run.mjs --serial emulator-5554 --info-noop --no-daemon --out /tmp/overhead-noop

# Plain-against-plain A/A dry run (builds only overheadPlain, interleaves two control labels on the same APK).
node scripts/overhead/run.mjs --serial emulator-5554 --dry-run --no-daemon --out /tmp/overhead-dry-run

# Optional: remove the installed overhead APK(s) after the batch finishes.
node scripts/overhead/run.mjs --serial emulator-5554 --dry-run --uninstall --no-daemon --out /tmp/overhead-dry-run
```

Standalone scripts (compatible with the spike's `runs-*.jsonl` format under `docs/verification/data/`):

```bash
node scripts/overhead/measure.mjs --serial emulator-5554 --variants plain,extended --rounds 80 --out runs.jsonl --hostwatch hostwatch.txt
node scripts/overhead/analyze.mjs runs.jsonl --gate --baseline plain --candidate extended --min-samples 80
node scripts/overhead/phases.mjs runs.jsonl
```

Gate exit codes (Confirmed Decision 12 of ADR 0005, evaluated on `totalTime` and `ready` for both screens):

- `0`: **PASS** — median change `< +5%` and 95 % bootstrap upper bound `< +10%` on every gated metric (or report-only
  on API 28 unless `--gate` is passed).
- `1`: **FAIL** — any 95 % lower bound `> +5%`, missing required metric, insufficient samples, or launch errors.
- `2`: **REVIEW** — inconclusive (median `>= +5%` or 95 % upper `>= +10%` while all lower bounds `<= +5%`); escalate
  with the numbers.
- `3`: CLI usage, Gradle build, APK probe-guard mismatch, or runtime error.

A manual GitHub Actions workflow (`.github/workflows/overhead.yml`, `workflow_dispatch` only — never a required PR
check) runs the same harness and uploads `runs.jsonl`, `stats.txt`, `phases.txt`, `hostwatch.txt`, and `gate.json`.
GitHub-hosted `swiftshader` emulators are indicative only; official ADR 0005 gate runs use the API 36 host-GPU
reference emulator on a quiet machine. See
[Overhead harness verification](verification/overhead-harness-2026-12-05.md) for the spike parity check and
emulator dry-run record.

## Local CLI installation

To use the checkout's CLI from any terminal directory, build it and create a global npm link:

```bash
npm run build:cli
npm link --workspace lionscope --ignore-scripts
lionscope --version
lionscope
```

The npm global bin directory must be on `PATH`. The link uses this checkout's built files, so rebuild after
CLI/dashboard changes. For an independent installed release, use `npm install -g lionscope@latest` instead.
See [Configuration](configuration.md#background-lifecycle) for background commands and operational logs.
