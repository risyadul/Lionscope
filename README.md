# Lionscope

Lionscope is a lightweight Android profiler and Layout Inspector in your browser, and your AI agent can use it
too. No Android Studio needed: run `npx lionscope@latest`, pick a device and an app.

[Lionscope Desktop](docs/native.md) is a native Rust and GPUI client for the same local session.
Run it on macOS with `cd native && cargo run --locked -p lionscope-desktop`. Pass `-- --demo` for an
offline example or `-- --adb-only` to profile directly with Rust and adb. The web dashboard remains available.

- **Profile**: CPU, memory, frame rendering, main-thread stalls, layout inflation and logcat for one app, on a
  single shared time axis. With the SDK, each stall names the line that blocked and where its work came from (an
  RxJava chain and the line that subscribed it, a coroutine, a posted Runnable, a click).
- **Inspect**: freeze the screen, click a view, and see its attributes; with the SDK, also the XML layout and
  line it came from and the Fragment that owns it, the composables of Compose screens with the Kotlin line that
  calls them, and live edits of a View's properties (padding, size, colors with a picker, text…) on the running
  app.
- **Network**: with the SDK's OkHttp interceptor, see the app's HTTP requests (headers, bodies, timings) on the same
  time axis, copy complete requests as cURL, and mock responses or failures. Protocol 14 preserves original
  captured values, including auth credentials.
- **Storage**: browse SharedPreferences and registered Room databases, edit row drafts including primary keys,
  and run SQL in the Query console or through MCP/CLI tools. Permissions start enabled and can be changed live from the dashboard or CLI.
- **Operate**: see and control emulators (which it can also boot headless) and USB devices right next to the
  charts, and move them to another location on a map.
- **AI agents**: the same data as tools over MCP or a CLI (Claude Code, Cursor, VS Code, Codex, …). Select a view
  in the Inspector and ask your agent about "this element".
- **Reproduce & verify**: AI agents can reproduce bugs and verify their own Android changes end-to-end—opening deep
  links, installing APKs, clearing target app data, toggling runtime permissions, testing rotation, dark mode and font
  scale (with automatic restore), waiting for screens/network/UI idle, running gestures, diffing UI trees and
  screenshots, and inspecting notifications.

The [local performance baseline](docs/verification/performance-2026-11-16.md) records dashboard, SDK and emulator
mirror measurements, with their test conditions and limits. Results depend on the app, capture settings and
device; those measurements are not a general overhead guarantee.

It works in two modes:

- **ADB-only** (no app changes): everything is collected through `adb shell` (`/proc`, `dumpsys`, `logcat`).
- **With the optional SDK** in the app's **debug** build: adds which screen is on top (Activity, Fragment,
  DialogFragment), per-frame `FrameMetrics` with a stage-by-stage breakdown, grouped per screen, and main-thread
  stalls with the app code line that caused them and where their work came from (plus opt-in StrictMode
  violations), layout inflation timing, the Layout Inspector's own view tree with layout sources and owners, the
  composables of Compose screens, live edits of Views, and (with one line in your `OkHttpClient`) the app's HTTP
  traffic and mock responses.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
  <img alt="Lionscope dashboard profiling the sample app: the emulator's screen in the Device column on the left, the screens lane, CPU, memory and rendering charts on one time axis with logcat below, and the Screens tab on the right" src="docs/images/dashboard-light.png">
</picture>

<sub>The bundled sample app on a headless emulator, operated from the Device column: screen bands across all
charts, SDK FrameMetrics in the Rendering lane, logcat below the timeline, and the Screens tab ranking the
screens by jank.</sub>

<!-- docs:added -->

## What the dashboard shows

The Obsidian Signal dashboard keeps your recording running as you move between three areas.
Use the rail or open **Workspaces** on a narrow screen.

- **Live** shows Performance, Layout Inspector, Network, Storage and Device & E2E.
- **Reports** at `/reports` opens Overview, Screens, Sessions and Compare for saved recordings.
- **Artifacts → APK Analyzer** at `/artifacts/analyze` compares builds without a connected device.

Start with adb. The [optional Android CLI](docs/configuration.md#optional-android-cli) adds capabilities
individually, including delta installs, screenshot labels, advanced traces, heap dumps and build analysis.
Check the CLI badge for support. Without the CLI, you can still import analysis JSON.

See [What the dashboard shows](docs/dashboard.md) for the full tour.

- [Finding the line that blocks the main thread](docs/features/stalls.md)
- [Layouts: what inflating XML costs](docs/features/layouts.md)
- [App startup: cold, warm and hot TTID and TTFD](docs/features/startup.md)
- [Layout Inspector: pick a view, see where it came from](docs/features/layout-inspector.md), and editing views live
- [Network: requests and mocks](docs/features/network.md)
- [Saved state: what makes it too large](docs/features/saved-state.md)
- [Operating the emulator or a physical device from the dashboard](docs/features/device.md)
- [Changing the device's location](docs/features/location.md)
- [Storage: reading and editing app data live](docs/features/storage.md)
- [Reports: which screen was slow, why, and did a change fix it](docs/features/reports.md), from sessions
  recorded automatically, with before/after Compare

<!-- /docs:added -->

## Requirements

- Node.js ≥ 22.12
- Android SDK platform-tools (`adb`). Lionscope looks for it in `LIONSCOPE_ADB`, `$ANDROID_HOME`,
  `$ANDROID_SDK_ROOT`, `~/Library/Android/sdk`, then `PATH`.
- A device or emulator with USB debugging enabled, running Android 6.0 (API 23) or newer for profiling.
  SDK FrameMetrics and UI-helper tree operations require API 24. See [Known limitations](docs/limitations.md).

## Quick start

```bash
npm install -g lionscope@latest
lionscope
# open http://localhost:8701
```

`lionscope` starts the server in the background and returns your terminal. Closing the terminal leaves it
running. Use `lionscope status`, `lionscope logs --follow` and `lionscope stop` to manage it. For a server attached
to this terminal, run `lionscope --foreground`. It starts on demand; run it again after a reboot.

For a one-off run without global installation, use `npx lionscope@latest`.

All four permissions start enabled: agent device control, Network bodies for agents, Storage read and Storage
write. Open **Permissions** in the dashboard to turn any off without restarting. CLI equivalents include
`lionscope permissions --disable-storage-write` and `lionscope --disable-device-control`; flags also update a
running server. Choices are saved locally per server port. See [Configuration](docs/configuration.md).

`@latest` makes npx check for a new release; a bare `npx lionscope` can keep running a version it cached
earlier.

From source instead (the npm package may lag the latest git tag):
`git clone https://github.com/risyadul/Lionscope.git && cd Lionscope && npm install && npm run lionscope`.

Pick the device, pick the app, press **Start**. Nothing needs to be installed on the device for the ADB-only
mode. `npx lionscope --help` lists the options (`--port`, `--device-port`, `--adb`, `--allow-device-control`,
`--allow-network-bodies`, `--allow-storage-read`, `--allow-storage-write`)
and the `mcp` and `query` commands for [AI agents](docs/agents.md); the
[`lionscope`](https://www.npmjs.com/package/lionscope) package is a single bundled file plus the built
dashboard, with no runtime dependencies.

## Adding the SDK (optional, debug builds only)

The SDK is published on [JitPack](https://jitpack.io/#risyadul/Lionscope). It is a public artifact: no
credentials or opt-in property are needed.

```groovy
// settings.gradle (dependencyResolutionManagement) or app/build.gradle repositories
maven { url "https://jitpack.io"; content { includeGroup "com.github.risyadul.Lionscope" } }
// app/build.gradle
debugImplementation "com.github.risyadul.Lionscope:lionscope:0.14.0"
```

If the project uses `dependencyResolutionManagement`, the `maven` block goes in `settings.gradle` /
`settings.gradle.kts`; otherwise in the module's `repositories`. The `content { includeGroup … }` filter keeps
JitPack from serving anything except Lionscope.

No code changes are needed for automatic profiling: the SDK starts itself through androidx.startup, and only
does anything in a debuggable build and in the app's main process. When a session starts, the server runs
`adb reverse tcp:8700 tcp:<gateway port>` for the selected device itself and removes it when the session stops.
If an app removes androidx.startup's `InitializationProvider`, call `Lionscope.install(context)` from
`Application.onCreate`.

An optional Gradle plugin (`io.github.risyadul.lionscope`, AGP 8.0+) ships on the Gradle Plugin Portal starting with
the next release; see [The SDK](docs/sdk.md#gradle-plugin-iogithubrisyadullionscope) for its configuration and release
safety checks.

<!-- docs:added -->

Apps that call the SDK's API (`Lionscope.install()`, `Lionscope.trackNavigation()`,
`Lionscope.okHttpInterceptor()`, `Lionscope.trackDatabase()`, …) also need the `lionscope-noop` artifact in release
builds. That, screen names, Navigation Compose, the Network interceptor and what the SDK costs when no dashboard is connected are in
[The SDK](docs/sdk.md).

## Use with AI agents

AI coding agents (Claude Code, Cursor, VS Code, Codex, …) get the dashboard's data and end-to-end reproduce/verify tools
over MCP (`npx -y lionscope mcp`) or the shell (`npx lionscope query <tool>`). Device tools follow the enabled-by-default
device-control permission and any client restrictions. Setup for each client, the tools, the agent skill and the safety notes
are in [Use with AI agents](docs/agents.md).

## Architecture

The server, the dashboard, the SDK and how they connect: [Architecture](docs/architecture.md).

## Security model

What the server accepts, from where, and what reaches an agent: [Security model](docs/security.md).

## Known limitations

See [Known limitations](docs/limitations.md).

## Configuration

Flags and environment variables: [Configuration](docs/configuration.md).

## Development

Building and testing from source: [Development](docs/development.md).

<!-- /docs:added -->

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
