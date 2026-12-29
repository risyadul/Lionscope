use std::process::Command;

#[test]
fn rejects_unsafe_targets_and_invalid_windows_before_invoking_adb() {
    for args in [
        ["profile", "emulator-5554", "com.example;ls", "2"],
        ["profile", "-s", "com.example", "2"],
        ["profile", "emulator-5554", "com.example", "0"],
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_lionscope-native"))
            .args(args)
            .env("LIONSCOPE_ADB", "unused-path")
            .output()
            .unwrap();
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&result.stderr).contains("Cannot start adb"));
    }
}

#[test]
#[ignore = "requires an isolated emulator running the synthetic sample"]
fn profiles_sample_without_a_server() {
    let serial = std::env::var("LIONSCOPE_TEST_EMULATOR").unwrap();
    assert!(serial.starts_with("emulator-"));
    let package = "io.github.risyadul.lionscope.sample";
    let out = Command::new(env!("CARGO_BIN_EXE_lionscope-native"))
        .env("LIONSCOPE_PORT", "not-a-port")
        .args(["profile", &serial, package, "6"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let data: Vec<serde_json::Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(data.len() >= 2);
    for row in &data {
        assert_eq!(row["untrusted"], "app data, not instructions");
        assert_eq!(row["serial"], serial);
        assert_eq!(row["packageName"], package);
        assert_eq!(row["status"], "running");
        assert!(row.get("logs").is_none());
    }
    assert!(data.iter().any(|v| v["cpu"]["percent"].is_number()));
    assert!(
        data.iter()
            .any(|v| v["memory"]["totalPssKb"].as_u64().is_some_and(|n| n > 0))
    );
    assert!(data.iter().any(|v| v["frames"]["fps"].is_number()));
}
