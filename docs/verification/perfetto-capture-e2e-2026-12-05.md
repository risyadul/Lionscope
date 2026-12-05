# Perfetto capture manual E2E verification, 5 December 2026

Manual emulator E2E verification for issue #89 (ADR 0005, Perfetto P1) covering Android API 29, 30, and 31+.

## Host and toolchain

- Host: macOS arm64 (`darwin/arm64`), Node.js v26.8.2, `adb` 37.0.0, Android Emulator 37.2.12.
- `trace_processor_shell`: pinned `v59.1` (`mac-arm64`, 14 376 168 bytes, SHA-256
  `8488edbefadfc4be152cda1d42d9bfcede8b47638295eb85eb3bad8cd148fdf4`), downloaded via
  `TraceProcessorResolver.downloadConfirmed()` into a temporary cache directory and deleted after the runs.
- Committed synthetic fixture trace (`server/test/fixtures/perfetto-synthetic.pftrace`, 220 bytes) was also
  verified directly against the real `trace_processor_shell` v59.1 binary: resolved `com.example.shop`
  (`pid: 1234`, `matchedByPid: true`), monotonic/realtime clock bounds, and both synthetic slices
  (`Choreographer#doFrame`, `inflate`).

## Shared procedure per AVD

1. Created a dedicated throwaway AVD (`pixel_4a` profile, Google APIs `arm64-v8a` image) and cold-booted it
   headless (`-no-window -gpu host -no-boot-anim -no-snapshot-load -no-snapshot-save`) on an unused console port.
2. Probed `ro.build.version.sdk` and `init.svc.traced` via `SystemTraceService.probeDevice()`.
3. Launched `com.android.settings/.Settings` and resolved its live PID (`pidof com.android.settings`).
4. Started capture via `SystemTraceService.startCapture()` (single binary `TraceConfig` encoded with `protobufjs`
   7.6.6 from vendored Perfetto v59.1 protos, piped via `adb shell -T -e none perfetto -c - --background -o
/data/misc/perfetto-traces/lionscope.pftrace`).
5. Executed 5 scroll swipes on Settings over ~5 s, then called `SystemTraceService.stopCapture()` (`kill -TERM`,
   polled `/proc/<pid>` until gone, checked remote file size, pulled, cleaned up on-device file, and parsed one-shot
   with `trace_processor_shell` v59.1).
6. Verified remote file state after cleanup, shut down the emulator (`adb emu kill`), and deleted the throwaway AVD.

## Results

| Run | Image / AVD                                                     | API | `traced` check                                                                                                                                            | Trace size   | On-device cleanup                                                  | Parsed rows (`trace_processor_shell` v59.1)                                                                                                                                                                                                                                                                                                                    | Outcome  |
| --- | --------------------------------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1   | `system-images;android-29;google_apis;arm64-v8a` (`ls_p89_a29`) | 29  | `running`                                                                                                                                                 | 43 730 648 B | `shrunk` (remote file reduced to `486` B via ~0.1 s minimal trace) | `target` PID 924 (`matchedByPid: true`), `slices: 10 605`, `threadStates: 2 589`, `frameTimelineQueried: false` (`0`), `cpuFrames: 269`, `vsyncPeriodNs: 19 060 568` (322 samples), SF counters `FrameMissed` / `GpuFrameMissed` / `HwcFrameMissed`, `gcEvents: 2`, `gcWaits: 2`, `estimatedBytes: 2.65 MB`                                                    | **PASS** |
| 2   | `system-images;android-30;google_apis;arm64-v8a` (`ls_p89_a30`) | 30  | Tested `traced` off (`setprop persist.traced.enable 0` → typed `traced_disabled` error, `persist.traced.enable` left at `0`), restored to `1` (`running`) | 59 471 444 B | `deleted` (remote file `ABSENT`)                                   | `target` PID 1247 (`matchedByPid: true`), `slices: 12 126`, `threadStates: 3 897`, `frameTimelineQueried: false` (`0`), `cpuFrames: 336`, `vsyncPeriodNs: 19 157 922` (371 samples), SF counters `PrevFrameMissed` / `PrevGpuFrameMissed` / `PrevHwcFrameMissed`, `gcEvents: 1`, `estimatedBytes: 3.21 MB`                                                     | **PASS** |
| 3   | `system-images;android-31;google_apis;arm64-v8a` (`ls_p89_a31`) | 31  | `running`                                                                                                                                                 | 22 504 196 B | `deleted` (remote file `ABSENT`)                                   | `target` PID 1182 (`matchedByPid: true`), `slices: 20 000`, `threadStates: 1 889`, `frameTimelineQueried: true` (`129` frames: `18` app jank, `121` SF jank), `cpuFrames: 22`, `vsyncPeriodNs: 16 940 163` (245 samples), SF counters `PrevFrameMissed` / `PrevGpuFrameMissed` / `PrevHwcFrameMissed`, `gcEvents: 2`, `gcWaits: 45`, `estimatedBytes: 4.60 MB` | **PASS** |

## Still open

- **Real non-Pixel Android 10 (API 29) physical phone with `traced` off** (user build) has not been checked yet
  (no physical device was used). This check remains required before API 29 support is announced, to verify the
  `traced_disabled` error, the advised `adb shell setprop persist.traced.enable 1` command, and `perfetto` from
  `adb shell` on OEM hardware.
