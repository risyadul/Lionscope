# Native Lionscope

The Cargo workspace under `native/` builds independently of the npm packages. Use rustup with the
toolchain in `native/rust-toolchain.toml`. Run Cargo from `native/` so rustup picks up that file.

## Inspect files locally

```sh
cd native
cargo build --locked -p lionscope-core
./target/debug/lionscope-native analyze /path/to/app.apk
./target/debug/lionscope-native analyze /path/to/dump.hprof
```

The command prints JSON. No server, device or network connection is needed after the build.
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
Set `LIONSCOPE_PORT` to select another port. It does not create or stop a server on its own.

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

## Checks

```sh
cd native
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```
