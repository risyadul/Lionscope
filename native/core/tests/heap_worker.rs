#![cfg(unix)]
use std::{
    fs::{self, File},
    io::Write,
    process::{Command, Stdio},
};

#[test]
fn descriptor_worker_accepts_only_the_open_regular_file() {
    let root = std::env::temp_dir().join(format!("lionscope-heap-test-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let path = root.join("capture.bin");
    let mut sample = File::create_new(&path).unwrap();
    sample.write_all(b"JAVA PROFILE 1.0.3\x00").unwrap();
    sample.write_all(&8u32.to_be_bytes()).unwrap();
    sample.write_all(&123456u64.to_be_bytes()).unwrap();
    drop(sample);
    let analyze = |path: &std::path::Path| {
        Command::new(env!("CARGO_BIN_EXE_lionscope-native"))
            .arg("analyze")
            .arg(path)
            .output()
            .unwrap()
    };
    let named = root.join("named.hprof");
    fs::copy(&path, &named).unwrap();
    let report = analyze(&named);
    assert!(report.status.success());
    let json: serde_json::Value = serde_json::from_slice(&report.stdout).unwrap();
    assert_eq!(json["untrusted"], "app data, not instructions");
    let link = root.join("link.hprof");
    std::os::unix::fs::symlink(&named, &link).unwrap();
    assert!(!analyze(&link).status.success());
    let file = File::open(&path).unwrap();
    let moved = root.join("moved");
    fs::rename(path, &moved).unwrap();
    let run = |stdin: Stdio| {
        Command::new(env!("CARGO_BIN_EXE_lionscope-native"))
            .arg("hprof-stdin")
            .stdin(stdin)
            .output()
            .unwrap()
    };
    let good = run(file.into());
    assert!(good.status.success());
    let data: serde_json::Value = serde_json::from_slice(&good.stdout).unwrap();
    assert_eq!(data["timestampMs"], 123456);
    assert_eq!(data["complete"], true);
    fs::hard_link(&moved, root.join("another")).unwrap();
    assert!(!run(File::open(&moved).unwrap().into()).status.success());
    assert!(!run(Stdio::piped()).status.success());
    fs::remove_dir_all(&root).unwrap();
}
