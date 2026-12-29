//! Opt in against a separate test server and the synthetic, SDK-enabled sample app.
use lionscope_core::{
    client::{Host, Packet, ScreenInfo},
    live::{Live, Update},
};
use std::time::{Duration, Instant};

#[test]
#[ignore = "requires isolated server, active sample app and a mirror-capable emulator"]
fn sample_session_visits_reports_and_screen() {
    assert!(std::env::var_os("LIONSCOPE_PORT").is_some());
    let host = Host::from_env().unwrap();
    let mut feed = host.live().unwrap();
    let mut state = Live::default();
    let start = Instant::now();
    loop {
        assert!(
            start.elapsed() < Duration::from_secs(12),
            "missing snapshot"
        );
        if let Some(update) = feed.read().unwrap() {
            let snapshot = matches!(update, Update::Snapshot { .. });
            state.apply(update);
            if snapshot {
                break;
            }
        }
    }
    assert_eq!(
        state.session.package_name.as_deref(),
        Some("io.github.risyadul.lionscope.sample")
    );
    assert!(state.session.sdk.unwrap().connected);
    let serial = state.session.serial.unwrap();
    assert!(serial.starts_with("emulator-"));
    assert!(!state.samples.cpu.is_empty());
    assert!(!state.samples.memory.is_empty());
    assert!(!state.samples.frames.is_empty());
    let visits = host.visits().unwrap();
    let timeline = host.timeline(visits[0].id).unwrap();
    assert_eq!(timeline.visit.enter_ts, visits[0].enter_ts);
    let reports = host.reports().unwrap();
    let current = reports.iter().find(|r| r.active).unwrap();
    assert_eq!(host.report(&current.id).unwrap().header.id, current.id);
    let mut screen = host.screen(&serial, true).unwrap();
    let mut info = false;
    let start = Instant::now();
    loop {
        assert!(
            start.elapsed() < Duration::from_secs(12),
            "missing mirror frame"
        );
        match screen.read().unwrap() {
            Some(Packet::Info(ScreenInfo::ScreenInfo { serial: device, .. })) => {
                assert_eq!(device, serial);
                info = true;
            }
            Some(Packet::Png(data)) => {
                assert!(info && data.starts_with(b"\x89PNG"));
                break;
            }
            Some(Packet::Info(ScreenInfo::ScreenError { .. })) => {
                panic!("emulator mirror unavailable")
            }
            _ => {}
        }
    }
}
