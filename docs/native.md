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

## Checks

```sh
cd native
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```
