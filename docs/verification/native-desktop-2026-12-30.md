# Lionscope Desktop verification on macOS

Implementation through `54de851`, based on `86147af`. Tested on Apple Silicon, macOS 27.3.1,
Xcode 26.6, Rust 1.101.0, GPUI 0.3.0, Node 26.12.1 and an isolated Android API 36 arm64 emulator.
All app data and device screenshots came from the Lionscope sample. See the [native guide](../native.md)
for the commands, required environment variables and the scope of each mode.

## What ran

| Check                                                                                                      | Result                                                                                              |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `cargo fmt --all --check`                                                                                  | Passed                                                                                              |
| `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`                            | Passed                                                                                              |
| `cargo test --workspace --locked`                                                                          | 37 passed, 4 integration tests reserved for the environment below                                   |
| `cargo test --workspace --locked -- --ignored`                                                             | All 4 passed on the dedicated server and emulator                                                   |
| `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run docs:check`, `npm run release:check` | Passed                                                                                              |
| `npm test -- --maxWorkers=2`                                                                               | 3,634 tests passed in 231 files with pinned Perfetto v59.1                                          |
| `npm run build:cli` and `native/macos/package.sh`                                                          | Passed on macOS arm64. Vite warned about large chunks                                               |
| `./gradlew --no-daemon --max-workers=4 :sample:assembleDebug`                                              | Passed. ASM reported an unresolved AppCompat ContextThemeWrapper. The debug APK launched and linked |

The first JavaScript run skipped the real Perfetto export round trip because the executable was absent.
The pinned macOS binary passed the manifest SHA-256 check. The focused suite and the full run with
`LIONSCOPE_REQUIRE_TRACE_PROCESSOR=1` and `LIONSCOPE_TRACE_PROCESSOR` set passed. The Android SDK
itself and the browser UI were unchanged. This run did not exercise the full Gradle or Playwright matrices.

## Runtime coverage

- Launched the packaged GPUI executable, checked its window in the background and captured rendered
  frames with the GPUI visual harness at 1360 × 850 and 930 × 650. The demo ran disconnected.
- The shared CLI started a sample session, read metrics and recordings, and decoded both a PNG
  and H.264 from the isolated emulator. The native mirror clicked the sample's deliberate stall button.
  The SDK reported a 400 ms stall. Stopping and starting from GPUI produced a new session and SDK link.
- The visit waterfall displayed SDK data with the mirror open. One Compose visit contained 506 spans.
  Paging exposed the remaining six after the first 500 and returned to page one with the same visit ID.
  Filtering and ordering operate on each page.
- Selected a view on an Inspector screenshot and verified the shared selection through
  `get_inspector_selection`. Read synthetic preferences, a Room schema and the sample's item table.
  Read the request and response of a POST to the local sample API. Navigating away cleared the details.
- Direct ADB collected CPU, PSS, frame counts and process-filtered Logcat. Stopping the sample process
  made the worker wait. It resumed with a fresh CPU baseline under the new PID. A synthesized test
  covers simultaneous windows and 120 Hz timing. No high-refresh physical device was tested.
- The Rust MCP bridge negotiated stdio, listed tools, preserved annotations and returned matching text
  and structured results for status. Repeated discovery on a separate server with all permissions off
  hid device and Storage tools.
- The bundled server processed an emulator heap through a local fixture that supplied the file in
  place of the Android CLI capture operation. The dump itself came from `am dumpheap`. This verifies
  server ingestion and summary compatibility, not Android CLI profiler-pack installation.

## Local heap summary measurement

A 65,578,475-byte HPROF 1.0.3 from the sample yielded identical summaries in TypeScript and Rust.
Both reported 37,354 class-load records, 161,856 string records and 57,507,771 heap payload bytes.
No heap objects or raw strings were exported to the report.

Build the app bundle first. Then run the following from the repository root with a trusted,
single-link HPROF file from the sample app.

```sh
node --import tsx native/macos/measure-heap.mjs /path/to/sample.hprof
```

The [final recorded run](data/native-heap-2026-12-30.json) alternated implementation order
for 36 pairs and discarded the first six pairs. Each timed call opened and checked the same local
file. The native path included spawning the release helper and receiving and validating JSON.
File closing, the parity assertion and the shared offset check were outside the timed section.
The native path advanced the shared descriptor to EOF. TypeScript used positioned reads.

| Reader               |   Median |      p95 |
| -------------------- | -------: | -------: |
| TypeScript           | 15.48 ms | 15.97 ms |
| Rust helper via Node |  7.44 ms |  7.81 ms |

An earlier comparison before reserving time for fallback measured 15.58 ms and 7.62 ms,
respectively. These are warm-cache summary timings on one file. They do not measure heap capture,
streaming, GPU performance, cold startup, energy use or end-to-end app impact.

## Review and corrections

### Standards

- The original helper and server both used a three-second budget. The worker now yields partial
  results after two seconds, the parent limits it to 2.5 seconds and fallback validates the header
  even if teardown was delayed. A regression test covers the slow helper.
- A screenshot gate now checks the foreground sample and the Inspector's package before saving.
  Direct mode deduplicates windows and infers refresh cadence. Local artifact opening rejects
  replacement symlinks and the CLI marks file-derived names as untrusted.
- Independent file and recording loading indicators have regression coverage. Readiness
  formatting is shared by live and recorded visits.

### Spec

- Both review passes identified the heap deadline overlap. Other fixes covered process turnover
  during polling, reversed app-list replies when switching devices and chart metadata that stayed
  on the latest reading while the user inspected an earlier point.
- Early GUI runs revealed missing text without the platform font backend and duplicate hover
  styling that crashed Stop confirmation. Both were corrected and retested. The original Inspector
  test expected a resource ID on every button. Compose exposed visible text without that ID.
  The revised harness verified image picking on both Views and Compose.

The native implementation is a phased migration. The shared SDK gateway, persistent recordings,
advanced inspection and automation still use the existing server. The Kotlin SDK and web dashboard
remain available. Distribution signing, notarization, Windows, Linux and physical-device testing are
outside this local validation.
