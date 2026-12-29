# Architecture

```
 device                                     laptop (everything listens on 127.0.0.1)

 app (debug) + :lionscope SDK ── TCP :8700 ── adb reverse ──▶ server/ SDK gateway (NDJSON)
 adbd ◀───────────── adb shell: /proc, dumpsys, logcat ─────── server/ collectors
                                                                 │
                                                                 ▼
                                                               session store (10 min)
                                                                 │ HTTP + WebSocket :8701
                                                                 ▼
                                                               dashboard/ in the browser
 emulator ◀── gRPC (EmulatorController, RGBA8888/PNG) ── server/ emulator manager (+ ffmpeg H.264) + /ws/screen
 phone ◀── adb forward ── scrcpy-server (H.264 + control) ───── server/ scrcpy session + /ws/screen
```

| Directory      | What it is                                                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocol/`    | The wire contract shared by server and dashboard: types (`wire.ts`), zod validation (`index.ts`), golden SDK lines (`fixtures/`), and `insights/`: the dashboard's figures (screens, stalls, layouts, logcat filter) as pure functions the agent tools reuse |
| `server/`      | Node.js + TypeScript: adb collectors and parsers, session store (10-minute ring buffers), WebSocket gateway, SDK gateway, and `agent/`: the AI agent tools behind `/mcp`, `/api/agent` and `lionscope mcp` / `query`                                         |
| `dashboard/`   | Vite + React + uPlot single-page app, served by the server                                                                                                                                                                                                   |
| `android-sdk/` | Gradle build: `:lionscope` (debug SDK), `:lionscope-noop` (release no-op), `:sample` (demo app)                                                                                                                                                              |
| `cli/`         | The `lionscope` npm package: the server bundled with esbuild into `dist/lionscope.mjs`, plus the built dashboard                                                                                                                                             |

## Native desktop and CLI

The [Rust workspace](native.md) adds two clients alongside the dashboard. The desktop reads `/ws`
and opens `/ws/screen` only for an explicitly requested mirror. One worker owns each socket.
Losing a connection discards its command channel and session state. The next connection starts with
a new hello and snapshot. Visit and report downloads run off the UI thread. A session change
invalidates pending visit results. Independent local file analysis continues across reconnects.
The Rust CLI uses the existing loopback JSON tool endpoint and keeps its complete outcome envelope.
The Node server still owns device discovery, the SDK link, recording, permission settings and agent tools.

Direct ADB mode is an explicit alternative to the shared connection. The native CLI and desktop
use the same Rust collector and bounded session projection. This mode starts no listener and
does not negotiate the SDK protocol. It cannot administer the shared server or use its device controls.

## Dashboard and Android CLI

[ADR 0007](adr/0007-unify-obsidian-signal-shell-and-android-cli.md) unifies Live (`/`), Reports
(`/reports`) and Artifacts (`/artifacts/analyze`) in one Obsidian Signal shell. The server returns
`index.html` for these routes. One store and one main `/ws` connection outlive workspace changes.
History navigation loads Reports and APK Analyzer on demand. The device mirror uses its own screen socket.
Reports reads recorded sessions over HTTP independently of the live metric buffers.

The server probes the [optional Android CLI](configuration.md#optional-android-cli) in the background.
The dashboard and agent tools read the same capability snapshot. Standard profiling uses adb.
Automatic installs and basic traces can fall back to adb. Heap capture and local artifact analysis
require their respective CLI commands.

## SDK transport

The SDK talks to the server over plain TCP with one JSON object per line rather than WebSocket: apps with
`usesCleartextTraffic=false` (or a network security config without localhost) would block `ws://localhost`,
while plain sockets are not subject to that policy. The Kotlin encoders and the server's validator are both
tested against the same golden file, `protocol/fixtures/device-messages.ndjson`.

The SDK's `hello` carries its protocol version (16 on the current development branch; 15 in release 0.14.0; 14 in 0.13.0); the server answers `welcome` with the lower
of that and its own
(the negotiated version, accepted from 1 to 1000), and lines of a message type the server does not know are
skipped and counted instead of closing the connection; known types are still validated strictly. From 0.1.1 on,
an SDK and a server from different releases therefore keep working together: a 0.1.1 server or SDK negotiates
protocol 1, and stalls and StrictMode are simply unavailable. The server drops invalid stall or StrictMode
messages instead of closing the link. A 0.1.0 server only accepts
protocol version 1 and closes the connection on unknown message types.

The network inspector needs device protocol 7 on both sides (SDK and server 0.9.0 or later): with an older server
the interceptor stays a pass-through, and an older SDK simply sends no requests. HTTP request and response lines
may be up to 256 KiB; Storage result lines also have a 256 KiB cap, with a 240 KiB SDK reply budget. Other SDK
lines keep the 64 KiB cap. The server's mock rules reach the SDK as flat lines of at most 512 KiB.

Storage begins at device protocol 11 and requires enabled server consent plus a proven profiling link.
All four permissions default on, with persistent per-port runtime settings. The SDK starts with Storage off
until its existing version-gated config arrives; permission changes push that config without replacing links.
Protocol 12 adds original Storage values and primary-key row edits; protocol 13 adds SQL on the registered
app-owned Room connection. The dashboard Query console and MCP/CLI SQL tools share the same Storage service,
validation and consent checks; the agent entry points add no wire messages. Protocol 14 preserves original captured Network values
and reports request completeness for Copy cURL. Protocol 15 adds in-app `appStartup` milestone and phase-breakdown
messages (replayed on cold connect); older negotiated links skip it and continue with ADB-only startup capture. Protocol 16 adds `spans` and `methodStats` (with `truncated` and optional `calls`, `probeNsPerCall` and
`untracked`) under the 64 KiB line cap, optional `visit` and `monoNs` on `screen`, optional `{monoNs, wallMs}`
clock `anchor` pairs on `hello` (sent by v16 SDKs; older servers strip unknown `hello` keys), `heartbeat` (v16
negotiated links only) and `spans`, optional `lib` and `startup` on `httpRequest` and HTTP listings, and Storage
library metadata (`lib` and `auto` on databases, `untracked` on listings, a 32-database cap on v16 links vs 16
below v16, and `library` as a table read-only reason on v16 vs `unsupported:library` on older links). On the
server, each profiling session keeps `SpanStore` (50 000 spans, 16 MB), `MethodStatsStore` (500 visits × top 200
rows, 4 MB, replaced per visit) and screen-visit records inside the 10-minute window, with reference-counted
interned label and library tables so repeated span names, method labels and `lib` coordinates are charged once
against the byte caps and classified for display (app vs AndroidX vs third-party). `ClockAnchorMapper` maps
`CLOCK_MONOTONIC` nanosecond timestamps through each link's `{monoNs, wallMs}` anchor to device wall time and
laptop time; messages without `monoNs` (or without an anchor) keep wall-ms placement and are flagged
`approximate`. Both `spans` and `methodStats` require a verified v16 profiling session link (same link-proof gate
as Network capture) and are sheddable under the device gateway's shared 100 lines/s budget. Network (`NetworkStore`,
`get_network`, `get_network_request`) and Storage (`StorageService`, `list_storage`) forward the v16 library
labels, startup flags and `untracked` count while older negotiated links retain their earlier behavior. See
[Storage](features/storage.md), [Network](features/network.md) and [App startup](features/startup.md) for bounds and contracts.

Stall origins use device protocol 9 (SDK and server 0.9.0): its stalls may carry the stack's outermost frames, the
RxJava hooks' findings and the coroutine name, and `config` carries the RxJava switch. With an older server the
SDK sends stalls as before and leaves its RxJava hooks off; stalls from an older SDK still get an origin from
their stack.

Emulator mirroring on `/ws/screen` negotiates `codec` (`auto`, `png`, `h264`; default `auto`): when a working
host `ffmpeg` H.264 encoder and browser WebCodecs are available, the server pulls `RGBA8888` over gRPC, encodes
Annex B H.264 on the host, and automatically falls back to gRPC `PNG` if encoding or browser decoding is
unavailable. Physical devices continue to stream H.264 from `scrcpy-server`.
