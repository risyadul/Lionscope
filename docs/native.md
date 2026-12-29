# Native Lionscope

The Cargo workspace under `native/` builds independently of the npm packages. Use rustup with the
toolchain in `native/rust-toolchain.toml`. Run Cargo from `native/` so rustup picks up that file.

![Native desktop showing live CPU, PSS, frame rate, screen visits and the mirrored Compose sample](images/native-desktop.png)

See the [macOS verification report](verification/native-desktop-2026-12-30.md) for test coverage,
performance measurements and known limitations.

## Desktop on macOS

Use the Xcode build tools and a Metal-capable Mac. GPUI compiles its shaders at runtime.
The desktop uses system fonts. The sidebar, compact toolbar, shared time axis and contextual
detail rows are native GPUI views. They are independent of the web dashboard’s design tokens.

```sh
# From the repository root, to build the existing server for Start local server
npm ci
npm run build:cli
cd native
cargo run --locked -p lionscope-desktop
```

If you already have a local server, you can skip the npm commands. For a different dashboard
port pass `-- --port 18701`. Run `cargo run --locked -p lionscope-desktop -- --demo` to open the
disconnected, synthetic example. It never connects to a device, sends commands or saves a recording.

1. Use **Start local server** if disconnected. It runs the existing CLI in the background and
   requires Node.js ≥ 22.12 and Android platform-tools. The client also reconnects if you start
   the server yourself. Close the window to leave the server and any active recording running.
2. Use **Profile app** (⌘K) and pick a device and package. The picker starts with user apps.
   Switch **User apps** to **All apps** to see system packages. Stop an existing session before
   starting another. **Stop** affects every attached client and requires confirmation.
3. Hover over CPU, PSS and FPS to compare the same instant. Choose a 30-second to 10-minute view.
   **Freeze** (⇧⌘P) holds the displayed samples while collection continues. Screen readiness
   prefixed with `~` is an estimate. The visit list shows the newest 50 visits. Open a visit
   for a waterfall of its steps. **Next** and **Previous** navigate 500 steps per page.
   Main-thread filtering, duration ordering and zoom apply to the displayed page.
   Select a step to see its full label and timing. Refresh the visit to return to page one.
4. Open **Mirror** (⌘M) to operate the selected device. Click or drag the frame, or use Back,
   Home and Recents. The separate screen socket negotiates H.264 with a PNG fallback for
   emulators. The mirror always shows the current device, even when the charts are frozen.
   Closing the mirror releases its connection.
5. Use ⌘1–⌘7 for Performance, Screen visits, Logcat, Network, Layout Inspector, Reports and
   Artifacts. Open Stalls from the sidebar. Click a filter or press ⌘F and type to narrow a list.
   Escape clears a filter or dismisses a dialog. **Capture** replaces the Inspector snapshot
   shared with the dashboard. Pick an element in the frozen screenshot to highlight its bounds
   and reveal its tree entry. Selecting a node sends that selection to the server. This image
   never sends device input. Only the separate live mirror operates the device.
6. In **Network**, choose a request, then **View capture** to load headers and bodies from
   the shared dashboard socket. The request and response views show only captured data, including
   existing omissions and truncation. Closing the detail or switching pages clears the payload.
7. In **Storage**, choose **List sources** to load the current SDK link’s registered databases
   and SharedPreferences names. Select a file, or select a database and then a table. Use **Next**
   for more rows, the column arrows for wide results and the refresh icon to return to page one.
   Click a cell to read the value and type. BLOBs show sizes. Truncation and legacy masking are
   preserved. The native pane is read only. See [Storage](features/storage.md) for read costs.
8. Open a file with ⌘O, drop it into the window, or pass a path as an argument. Local analysis
   works offline. Open **Reports** to review frame counts, readiness and blocked time by visit.

### Scope and privacy

The native client uses the same device, permissions and session as the web dashboard. It keeps
bounded live data in memory, including up to 5,000 log lines, 1,000 request summaries and 200 stalls.
URLs, view text and logs may include sensitive content. Network captures on SDK protocol 14+
can include original authorization headers, cookies and bodies. The agent-only Network bodies
permission does not control the desktop dashboard. Only copy trusted values. The desktop
does not request HTTP bodies or database labels for live timelines. Storage can display original
credentials on negotiated SDK protocol 12+. The pane discards results on navigation, permission
revocation, app, session or link changes. It never automatically reads the next page. It discards pending commands
when disconnected. Verify the session before repeating an operation whose outcome is unknown.

Use **Web dashboard** for advanced actions such as editing app storage and views, configuring network
mocks, comparing reports or capturing Perfetto traces. The current desktop build targets macOS.
Windows, Linux, physical-device mirroring and distribution signing require separate verification.

## Direct ADB without Node.js

Choose **Direct ADB** on the disconnected screen, or run one of these commands with the sample
open on an emulator. Replace the serial with the one printed by `devices`.

```sh
cd native
cargo run --locked -p lionscope-desktop -- --adb-only
cargo build --locked -p lionscope-core
./target/debug/lionscope-native devices
./target/debug/lionscope-native apps emulator-5554
./target/debug/lionscope-native profile emulator-5554 io.github.risyadul.lionscope.sample 30
```

This is a private, in-memory profiling session. The Rust worker starts the installed `adb` process
directly. Set `LIONSCOPE_ADB` to its absolute path if needed. Select an installed package. The worker
waits for its main process, measures CPU across all cores, samples PSS and reads HWUI frame history
without resetting it. It checks the PID and process start ticks before attributing a batch. No SDK
link, server, device input, recording or MCP connection is opened. Close the window or stop profiling
to end collection. Stopping leaves the app running. Use **Use local server** to return to shared mode.

The CLI prints one JSON object per poll for 1 to 3,600 seconds. Pass `--logs` to include Logcat.
The desktop displays Logcat by default. Data from adb is untrusted and may be sensitive. CPU and
frame rate need two samples. Direct mode counts each vsync once across windows and keeps the slowest frame. Jank uses the frame
deadline when available, then a reported or inferred refresh interval, then 60 Hz. Slow polls,
busy log buffers and HWUI history rollover can lose events. Memory is sampled roughly every three seconds. The process filter
uses `logcat --pid` and the most recent 250 lines per poll. Lines at a timestamp already delivered
can be missed. Logs are omitted if clock alignment is unavailable. The desktop's Direct ADB mode
requires API 24+ and access to process counters. Runtime verification covers the API 36 sample
emulator on macOS arm64. Other API levels and device vendors have not been validated here.

## Build a local Mac application

From the repository root on macOS, with npm dependencies installed, run the packaging script.

```sh
native/macos/package.sh
open native/target/macos/Lionscope.app
```

The script builds the locked Rust workspace in release mode and the production CLI and dashboard.
The resulting app targets the build machine’s architecture. Copy the entire app to another directory
if desired. It contains the GPUI executable, `Contents/MacOS/lionscope-native`, `Contents/MacOS/lionscope-mcp`, server assets, the
dashboard and dependency notices. It does not bundle Node.js, adb, FFmpeg or Android SDK tools.
For local server startup from Finder, install Node at a standard Homebrew location or start the server
from a terminal. For a disconnected example run `open native/target/macos/Lionscope.app --args --demo`.

When a server starts from this app bundle it delegates captured HPROF summaries to the native CLI.
The helper reads the already-open capture via stdin and returns partial counts after a two-second scan budget.
The server allows 2.5 seconds for the helper process. It validates the bounded structural
response and can fall back to the TypeScript reader within the same time budget. If the app attaches
to an existing server, that server keeps its original reader. Ordinary npm installs still work alone.

The bundle is ad-hoc signed for local testing. It has no Developer ID signature or notarization.
Review redistribution requirements, including the source-built OpenH264 decoder, before publishing.

## Inspect files locally

```sh
cd native
cargo build --locked -p lionscope-core
./target/debug/lionscope-native analyze /path/to/app.apk
./target/debug/lionscope-native analyze /path/to/dump.hprof
```

The command prints JSON with an untrusted-data marker. No server, device or network connection is needed after the build.
Only open trusted local files. Entry names and the resulting JSON are untrusted data.
Files must be regular files up to 512 MiB. Paths naming symbolic links are rejected.

- HPROF 1.0.2 and 1.0.3 use the server's record summary fields. The reader skips object and string
  payloads by offset. A three-second scan budget can yield a partial result with `complete: false`.
  Class-load counts are record counts. They cannot establish retained size or a leak.
- APK, AAB, AAR and JAR analysis reads classic single-disk ZIP metadata without extracting files.
  It lists up to 32 entries by packed size and counts DEX files and shared libraries. Directory
  metadata is limited to 24 MiB and 50,000 entries. The size inventory uses declared sizes. It
  does not verify CRCs, signatures, manifest properties or R8 diagnostics.

## Connect to a running server

Start Lionscope with the existing CLI. The Rust client connects to loopback on port 8701 by default.
Set `LIONSCOPE_PORT` to select another port. The Rust CLI does not create or stop a server on its own.

```sh
cd native
cargo run --locked --bin lionscope-native -- status
cargo run --locked --bin lionscope-native -- query get_summary '{"window":"1m"}'
```

The query command accepts the server's tool name and one JSON object. Read the complete response
including the untrusted-data warning. The process exits unsuccessfully for a tool error. Device,
Network and Storage permissions remain server-controlled. Mutations can change the app, the selected
session or device settings. If the connection fails, check state before taking further action.
The client does not automatically replay a command.

An opt-in integration test reads an existing SDK-enabled sample session on a mirror-capable emulator.
Use an isolated server with the Reports recorder enabled. Wait until a visit and CPU, memory and
frame samples exist. The test reads the session, timeline, recording and one PNG frame.

```sh
cd native
LIONSCOPE_PORT=18701 cargo test --locked -p lionscope-core --test local_server -- --ignored
```

## Native MCP over stdio

The Rust `lionscope-mcp` executable uses the official `rmcp` SDK. It connects to the existing
loopback `/mcp` endpoint on `LIONSCOPE_PORT` (default 8701). Start the server first. No desktop
window is needed. Use the absolute path to the built executable as the MCP client's command.
It accepts no command-line arguments.

```sh
cd native
cargo build --locked --release -p lionscope-mcp
LIONSCOPE_PORT=8701 ./target/release/lionscope-mcp
```

Discovery, schemas and tool calls come from the running server. Its permissions govern the entire
connection. This bridge does not accept client-side permission flags. Use the original
`lionscope mcp` if you need further client-specific restrictions or automatic server startup.
The bridge advertises only tools, limits stdin to 1 MiB per line and bounds upstream JSON and SSE
replies at 16 MiB. HTTP redirects, proxy routing and automatic POST replay on session expiry are
disabled. Treat interruption during a mutation as an unknown outcome and verify state before
acting again. The integration test below exercises discovery and the read-only status call.

```sh
cd native
LIONSCOPE_PORT=18701 cargo test --locked -p lionscope-mcp --test stdio -- --include-ignored
```

## Checks

```sh
cd native
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

## Visual checks

Run the macOS-only GPUI harness on a graphical login session. It draws frames using the native
renderer, checks sidebar navigation and writes PNGs for review, including a 930 × 650 window.
The feature is excluded from normal builds. Use a new directory for each run.

```sh
cd native
LIONSCOPE_BACKGROUND=1 LIONSCOPE_VISUAL_DIR="$PWD/target/visual-demo" \
  cargo run --locked --features visual-checks -p lionscope-desktop -- --demo
```

For live tests use only a dedicated loopback server, a disposable emulator showing the SDK sample’s
Home tab and synthetic app data. The harness verifies the foreground package with adb before
saving each live screenshot. No other app or client should use this server. The mirror test
needs a working host FFmpeg H.264 encoder. The recording test needs the recorder enabled.

```sh
cd native
export LIONSCOPE_PORT=18701 LIONSCOPE_TEST_EMULATOR=emulator-5724
cargo test --locked --workspace -- --ignored
LIONSCOPE_BACKGROUND=1 LIONSCOPE_VISUAL_DIR="$PWD/target/visual-device" \
  cargo run --locked --features visual-checks -p lionscope-desktop
```

Pass `-- --adb-only` to the live GPUI command to test a separate Direct ADB session against the
same sample. This test needs adb access and the emulator serial. It does not touch the shared session.

Set `LIONSCOPE_TEST_INSPECT=sample` to replace the current Inspector state and test picking
a visible sample view in the captured image. The selection is shared with other clients.

To check Network, use the [sample network demo](features/network.md) on the dedicated emulator,
make a successful POST to the local sample API’s `/v1/cart` and set `LIONSCOPE_TEST_NETWORK=sample`.
The test captures the synthetic request and response including sample credentials. Never use
an app containing private data.

To verify read-only Storage on a dedicated emulator, first open the sample’s `StorageActivity`
and set `LIONSCOPE_TEST_STORAGE=sample`. The check reads synthetic settings, the registered
`shop.db` schema and `item` rows, then verifies the view clears on navigation.

Optionally set `LIONSCOPE_TEST_APK` to an absolute path to the built sample APK. The two additional
test modes have side effects. `LIONSCOPE_TEST_INPUT=sample` replaces the shared Inspector snapshot,
clicks the sample’s deliberate stall button through the mirror and checks for a recorded stall.
`LIONSCOPE_TEST_CYCLE=sample` **stops and restarts the session**, exercising the target picker and
checking the SDK reconnect. Leave both unset for read-only checks.

The desktop uses [GPUI](https://gpui.rs/), OpenH264 and locally embedded Lucide icons.
See the [Lucide license](../native/desktop/assets/LUCIDE-LICENSE).
