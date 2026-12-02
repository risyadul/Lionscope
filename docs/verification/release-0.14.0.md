# Release 0.14.0 candidate verification

Candidate prepared and locally verified on 3 December 2026; no tag or package has been published.

The candidate is `main` at `801fd2b` (PRs #46, #47, #60, #61, #64 and #66 merged through review) plus the
version-preparation commit on `chore/release-0.14.0`. Package version is 0.14.0; dashboard and device protocols
are 15.

## Release metadata

All five npm workspace versions, internal dependencies and lockfile entries, the Android SDK/no-op version, MCP
metadata, Claude Code plugin pins, the packaged skill and current install snippets agree on **0.14.0**. Historical
0.13.0+ compatibility references (Storage needs SDK 0.13.0+) and golden fixtures are unchanged. External lockfile
dependencies did not change. `npm run release:check` passed.

## Checks and artifacts

- `npm run release:check`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run docs:check`,
  `npm run build:cli` and `git diff --check`: passed. The Vite large-chunk advisory remains.
- `npm test -- --maxWorkers=2`: **2,692 tests / 164 files passed**.
- `npm run test:ui`: **72 cases passed** across the Chromium mouse/touch and light/dark configurations. These are
  synthetic component checks, not device evidence.
- `./gradlew :lionscope:test :lionscope-noop:assemble :sample:assembleDebug :ui-helper:test :ui-helper:helperJar --max-workers=2`
  with JDK 17: passed in 7m01s. SDK debug, release and OkHttp 5 each passed **663 tests**; UI-helper passed **9**.
  No-op and sample assembly passed. Android lint was not run for this candidate.
- Rebuilt UI-helper SHA-256 matched the vendored jar:
  `6912534db3c6edcdb9eb1c5fafe98e3d717bbbf59d3d49495d77bb56ad8471b2`.
- `npm pack --workspace lionscope --ignore-scripts --json`: produced a **29-file** tarball with the built CLI,
  dashboard, vendored helpers, LICENSE and NOTICE. A temporary consumer installed that exact tarball on **Node
  22.12.0** (official archive, SHA-256 checked). Version/help, background start/status/query/logs/stop and
  foreground HTTP serving passed with isolated state and ports and a nonexistent adb; the API reported server
  version 0.14.0, and `query --list` included the new startup, gesture and wireless tools.
- JitPack-mode publication with `JITPACK=true VERSION=0.14.0` and
  `./gradlew :lionscope:publishToMavenLocal :lionscope-noop:publishToMavenLocal -Dmaven.repo.local=<temp> --max-workers=2`:
  passed. Both POMs have group `com.github.risyadul.Lionscope`, the expected artifact and version 0.14.0; both
  AARs embed `0.14.0`. The SDK POM depends only on `androidx.startup:startup-runtime`; no-op has no dependencies.
- `mcp-publisher validate`: `server.json` passed schema and semantic validation without publication.

| Artifact                  | SHA-256                                                          |
| ------------------------- | ---------------------------------------------------------------- |
| lionscope-0.14.0.tgz      | 3559242e82efbd2bdac6a291ab0337a68cb843ba72790cdcc98be4ded79aab61 |
| lionscope-0.14.0.aar      | 4100695b35ee5ebef9b948b9603087ab7442f7a0b1fb774e9babc4b579e6864a |
| lionscope-noop-0.14.0.aar | 3d769b9f123d16bdc4094d1a3774d055e4b599708cd7d39012a9e8fad94ae3a1 |

## Device evidence

From the release review on 2 and 3 December 2026, using a server built from `main` at `8621e1c` (before #64 and
#66, which change only the dashboard's default stream preset and the skill):

- `pinch --direction out` and `--direction in` on an API 31 emulator (Pixel 4a image, started outside Lionscope
  with `-gpu swiftshader_indirect`) over gRPC multi-touch: both reported 13 events sent, completed and lifted;
  `getevent` showed two tracking IDs spreading apart and converging, then both lifted. A visible zoom in a real app
  was not verified (the image's Google Maps required an update).
- Wireless ADB on a physical Android 15 phone: connected through Tailscale and over a shared local Wi-Fi network;
  pairing, connection and scrcpy mirroring worked. Mirroring lagged on both networks; measurements showed 40–1,400 ms
  ping and roughly 0.4 Mbps of adb throughput, so mirroring smoothness was not assessed.
- `boot_emulator` with `-gpu host` hung or exited for two AVDs on macOS 27.2.1 with emulator 37.2.12
  (GitHub issue #65).

This run does not prove remote JitPack resolution, npm or MCP registry publication, Windows/Linux installed-package
behavior, or the startup phase breakdown on a physical API 35+ device.
