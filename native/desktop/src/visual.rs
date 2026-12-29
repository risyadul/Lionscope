//! Optional macOS smoke test. Exercise GPUI's own dispatch tree and renderer even
//! on an occluded display. This module is excluded from shipping builds.
use crate::{Page, Workspace};
use gpui::*;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

const SAMPLE: &str = "io.github.risyadul.lionscope.sample";

fn safe_frame(source: crate::Source, s: &Workspace, target: &str) -> bool {
    if s.source != source {
        return false;
    }
    if source == crate::Source::Demo {
        return s.page != Page::Artifacts;
    }
    if s.live.session.serial.as_deref() != Some(target)
        || s.live.session.package_name.as_deref() != Some(SAMPLE)
    {
        return false;
    }
    if s.mirror
        .as_ref()
        .is_some_and(|mirror| mirror.serial != target)
    {
        return false;
    }
    if s.page == Page::Inspector {
        return s.live.inspection.as_ref().is_some_and(|snap| {
            snap.serial == target && snap.package_name.as_deref() == Some(SAMPLE)
        });
    }
    true
}

fn foreground(target: &str) -> bool {
    if !target
        .strip_prefix("emulator-")
        .is_some_and(|port| port.parse::<u16>().is_ok())
    {
        return false;
    }
    let Ok(runtime) = lionscope_core::adb::runtime() else {
        return false;
    };
    runtime
        .block_on(lionscope_core::adb::Adb::default().is_foreground(target, SAMPLE))
        .unwrap_or(false)
}

fn capture(window: &mut Window, cx: &mut App, out: &Path, name: &str) {
    window.draw(cx).clear(cx);
    let image = window.render_to_image().expect("render the GPUI frame");
    let width = f32::from(window.viewport_size().width) as u32;
    let height = f32::from(window.viewport_size().height) as u32;
    assert!(image.width() >= width && image.height() >= height);
    let resized =
        image::imageops::resize(&image, width, height, image::imageops::FilterType::Triangle);
    resized
        .save(out.join(format!("{name}.png")))
        .expect("write screenshot");
}

fn click(window: &mut Window, cx: &mut App, x: f32, y: f32) {
    let position = point(px(x), px(y));
    let button = MouseButton::Left;
    window.dispatch_event(
        PlatformInput::MouseDown(MouseDownEvent {
            position,
            button,
            click_count: 1,
            ..Default::default()
        }),
        cx,
    );
    window.dispatch_event(
        PlatformInput::MouseUp(MouseUpEvent {
            position,
            button,
            click_count: 1,
            ..Default::default()
        }),
        cx,
    );
}

pub fn schedule(window: &Window, cx: &mut Context<Workspace>, source: crate::Source) {
    let Some(out) = std::env::var_os("LIONSCOPE_VISUAL_DIR").map(PathBuf::from) else {
        return;
    };
    std::fs::create_dir_all(&out).unwrap();
    cx.spawn_in(window, async move |this, cx| {
        macro_rules! wait {
            ($ms:expr) => {
                cx.background_executor()
                    .timer(Duration::from_millis($ms))
                    .await
            };
        }
        macro_rules! state {
            ($body:expr) => {
                cx.update(|w, cx| {
                    this.update(cx, |view, cx| {
                        let result = ($body)(view, w, &mut *cx);
                        cx.notify();
                        result
                    })
                    .unwrap()
                })
                .unwrap()
            };
        }
        let serial = std::env::var("LIONSCOPE_TEST_EMULATOR").unwrap_or_default();
        macro_rules! require_sample {
            () => {{
                if source != crate::Source::Demo {
                    let target = serial.clone();
                    let safe = cx
                        .background_executor()
                        .spawn(async move { foreground(&target) })
                        .await;
                    assert!(
                        safe,
                        "Expected only the synthetic sample in the foreground."
                    );
                }
                assert!(
                    state!(|s: &mut Workspace, _, _| safe_frame(source, s, &serial)),
                    "Refusing a screenshot from a different app, session or device."
                );
            }};
        }
        macro_rules! capture {
            ($name:expr) => {{
                wait!(60);
                require_sample!();
                cx.update(|w, cx| capture(w, cx, &out, $name)).unwrap();
            }};
        }
        wait!(400);
        if source == crate::Source::Demo {
            capture!("performance");
            cx.update(|w, cx| click(w, cx, 76., 151.)).unwrap();
            wait!(100);
            assert_eq!(state!(|s: &mut Workspace, _, _| s.page), Page::Visits);
            capture!("waterfall");
            state!(|s: &mut Workspace, _, _| {
                s.selected_span = Some(3);
                s.zoom = 2.;
            });
            capture!("waterfall-zoom");
            state!(|s: &mut Workspace, _, _| {
                s.longest_first = true;
                s.main_only = true;
                s.selected_span = None;
                s.zoom = 1.;
            });
            capture!("waterfall-main");
            for (page, name) in [
                (Page::Logs, "logs"),
                (Page::Network, "network"),
                (Page::Stalls, "stalls"),
                (Page::Inspector, "inspector"),
            ] {
                state!(|s: &mut Workspace, _, cx| s.show(page, cx));
                capture!(name);
            }
            state!(|s: &mut Workspace, _, cx| s.show(Page::Performance, cx));
            cx.update(|w, _| w.resize(size(px(930.), px(650.))))
                .unwrap();
            wait!(280);
            capture!("small");
        } else if source == crate::Source::Direct {
            let device = std::env::var("LIONSCOPE_TEST_EMULATOR").unwrap();
            assert!(device.starts_with("emulator-"));
            let app = "io.github.risyadul.lionscope.sample";
            for _ in 0..100 {
                if state!(|s: &mut Workspace, _, _| s
                    .live
                    .devices
                    .iter()
                    .any(|d| d.serial == device))
                {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, _| s.list_apps(device.clone()));
            for _ in 0..120 {
                if state!(|s: &mut Workspace, _, _| s.live.apps.is_some()) {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, _| s.start(device.clone(), app.to_owned()));
            for _ in 0..140 {
                if state!(|s: &mut Workspace, _, _| s.live.samples.cpu.len() >= 4) {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, _| {
                assert!(s.direct() && s.live.session.active());
                assert_eq!(s.live.session.serial.as_ref(), Some(&device));
                assert_eq!(s.live.session.package_name.as_deref(), Some(app));
                assert!(
                    !s.live.samples.cpu.is_empty()
                        && !s.live.samples.memory.is_empty()
                        && !s.live.samples.frames.is_empty()
                );
                assert!(s.live.server_version.is_empty() && s.live.session.sdk.is_none());
            });
            capture!("direct");
            state!(|s: &mut Workspace, _, _| s.stop());
            wait!(500);
            state!(|s: &mut Workspace, _, _| assert!(!s.live.session.active()));
        } else {
            let target = std::env::var("LIONSCOPE_TEST_EMULATOR")
                .expect("use --demo or an isolated test emulator");
            assert!(target.starts_with("emulator-"));
            let verify = |s: &Workspace| {
                assert_eq!(s.live.session.serial.as_ref(), Some(&target));
                assert_eq!(
                    s.live.session.package_name.as_deref(),
                    Some("io.github.risyadul.lionscope.sample")
                );
            };
            for _ in 0..80 {
                if state!(|s: &mut Workspace, _, _| s.connected() && !s.samples().cpu.is_empty()) {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, w, cx| {
                verify(s);
                s.toggle_mirror(w, cx);
            });
            for _ in 0..100 {
                if state!(|s: &mut Workspace, _, _| s
                    .mirror
                    .as_ref()
                    .is_some_and(|m| m.image.is_some()))
                {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, _| {
                verify(s);
                assert!(s.mirror.as_ref().unwrap().image.is_some());
            });
            if std::env::var("LIONSCOPE_TEST_INPUT").as_deref() == Ok("sample") {
                use lionscope_core::live::Command;
                let original = state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    s.live.inspection = None;
                    assert!(s.send(Command::Inspect {
                        serial: target.clone()
                    }));
                    s.samples().stalls.len()
                });
                for _ in 0..80 {
                    if state!(|s: &mut Workspace, _, _| s.live.inspection.is_some()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    assert!(
                        s.live
                            .inspection
                            .as_ref()
                            .is_some_and(|snap| snap.serial == target
                                && snap.package_name.as_deref() == Some(SAMPLE))
                    );
                });
                capture!("mirror-before-input");
                let tap = state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    let snapshot = s
                        .live
                        .inspection
                        .as_ref()
                        .expect("missing Inspector snapshot");
                    assert_eq!(snapshot.package_name, s.live.session.package_name);
                    let display = snapshot.display.as_ref().unwrap();
                    let button = snapshot
                        .nodes
                        .iter()
                        .find(|node| {
                            node.resource_id.as_deref() == Some("block_main")
                                && node.visibility == "visible"
                        })
                        .expect("start on the sample app home tab");
                    let [x1, y1, x2, y2] = button.bounds;
                    let screen = s.screen_bounds.get().unwrap();
                    let x = screen.origin.x
                        + screen.size.width * ((x1 + x2) as f32 / 2. / display.width as f32);
                    let y = screen.origin.y
                        + screen.size.height * ((y1 + y2) as f32 / 2. / display.height as f32);
                    (f32::from(x), f32::from(y))
                });
                require_sample!();
                cx.update(|w, cx| click(w, cx, tap.0, tap.1)).unwrap();
                for _ in 0..60 {
                    if state!(|s: &mut Workspace, _, _| s.samples().stalls.len() > original) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    assert!(
                        s.samples().stalls.len() > original,
                        "expected injected sample stall"
                    );
                    s.bottom = Page::Stalls;
                });
            }
            capture!("live-mirror");
            let visit = state!(|s: &mut Workspace, _, _| s
                .visits
                .iter()
                .filter(|v| v.span_count > 0)
                .max_by_key(|v| v.span_count)
                .map(|v| v.id));
            if let Some(id) = visit {
                state!(|s: &mut Workspace, _, cx| s.visit(id, cx));
                for _ in 0..80 {
                    if state!(|s: &mut Workspace, _, _| s.timeline.is_some()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    let timeline = s.timeline.as_ref().expect("missing timeline");
                    assert_eq!(timeline.visit.id, id);
                    assert!(!timeline.spans.is_empty());
                    s.selected_span = timeline
                        .spans
                        .iter()
                        .max_by(|a, b| {
                            a.duration_ms
                                .unwrap_or_default()
                                .total_cmp(&b.duration_ms.unwrap_or_default())
                        })
                        .map(|span| span.seq_id);
                });
                capture!("live-waterfall");
                state!(|s: &mut Workspace, _, _| s.longest_first = true);
                capture!("live-longest");
                if state!(|s: &mut Workspace, _, _| s.timeline.as_ref().is_some_and(|v| v.has_more))
                {
                    for next in [true, false] {
                        state!(|s: &mut Workspace, _, cx| s.turn_page(next, cx));
                        for _ in 0..100 {
                            if state!(|s: &mut Workspace, _, _| !s.loading.active(Page::Visits)) {
                                break;
                            }
                            wait!(100);
                        }
                        state!(|s: &mut Workspace, _, _| {
                            assert_eq!(s.cursors.len(), usize::from(next));
                            assert_eq!(s.timeline.as_ref().unwrap().visit.id, id);
                        });
                        if next {
                            capture!("live-next-page");
                        }
                    }
                }
                state!(|s: &mut Workspace, _, cx| s.show(Page::Performance, cx));
            }
            state!(|s: &mut Workspace, w, cx| {
                s.toggle_mirror(w, cx);
                s.freeze();
                assert!(s.paused.is_some());
            });
            capture!("live-frozen");
            let inspect = std::env::var("LIONSCOPE_TEST_INSPECT").as_deref() == Ok("sample");
            if inspect {
                state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    s.live.inspection = None;
                    assert!(s.send(lionscope_core::live::Command::Inspect {
                        serial: target.clone()
                    }));
                });
                for _ in 0..80 {
                    if state!(|s: &mut Workspace, _, _| s.live.inspection.is_some()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, cx| s.show(Page::Inspector, cx));
                for _ in 0..80 {
                    if state!(|s: &mut Workspace, _, _| s.preview.picture.is_some()) {
                        break;
                    }
                    wait!(100);
                }
                capture!("live-inspector");
                let point = state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    let snap = s.live.inspection.as_ref().unwrap();
                    assert_eq!(snap.package_name, s.live.session.package_name);
                    let display = snap.display.as_ref().unwrap();
                    let bounds = s.preview.bounds.get().expect("no snapshot preview");
                    let (id, x, y) = snap
                        .nodes
                        .iter()
                        .filter(|n| n.clickable == Some(true) || n.text.is_some())
                        .find_map(|n| {
                            let [a, b, c, d] = n.visible_bounds?;
                            let x = (a + c) / 2;
                            let y = (b + d) / 2;
                            (snap.pick(x, y) == Some(n.id)).then_some((n.id, x, y))
                        })
                        .expect("sample app needs visible text or a clickable view");
                    (
                        id,
                        f32::from(
                            bounds.origin.x + bounds.size.width * (x as f32 / display.width as f32),
                        ),
                        f32::from(
                            bounds.origin.y
                                + bounds.size.height * (y as f32 / display.height as f32),
                        ),
                    )
                });
                cx.update(|w, cx| click(w, cx, point.1, point.2)).unwrap();
                wait!(300);
                state!(|s: &mut Workspace, _, _| {
                    assert_eq!(s.selected_node, Some(point.0));
                });
                capture!("picked");
            }
            if std::env::var("LIONSCOPE_TEST_NETWORK").as_deref() == Ok("sample") {
                state!(|s: &mut Workspace, _, cx| {
                    verify(s);
                    s.show(Page::Network, cx);
                    let id = s
                        .samples()
                        .http
                        .iter()
                        .rev()
                        .find(|req| {
                            req.method == "POST"
                                && req.url == "http://10.0.2.2:8745/v1/cart"
                                && req.status == Some(201)
                        })
                        .expect("make a sample cart request first")
                        .id;
                    s.select_request(Some(id));
                    s.fetch_request();
                });
                for _ in 0..80 {
                    if state!(|s: &mut Workspace, _, _| !s.live.network.waiting()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    let exchange = s.live.network.exchange.as_ref().expect("missing exchange");
                    assert_eq!(Some(exchange.id), s.selected_request);
                    assert!(
                        exchange
                            .request_body
                            .as_ref()
                            .and_then(|b| b.text.as_ref())
                            .is_some()
                    );
                    assert!(
                        exchange
                            .response_body
                            .as_ref()
                            .and_then(|b| b.text.as_ref())
                            .is_some()
                    );
                });
                capture!("network-response");
                state!(|s: &mut Workspace, _, _| s.request_body = true);
                capture!("network-request");
            }
            if std::env::var("LIONSCOPE_TEST_STORAGE").as_deref() == Ok("sample") {
                use lionscope_core::storage::Read;
                state!(|s: &mut Workspace, _, cx| {
                    verify(s);
                    s.show(Page::Storage, cx);
                    assert!(s.live.can_read_storage());
                });
                for request in [
                    Read::List,
                    Read::Prefs("app_settings".into()),
                    Read::Schema("shop.db".into()),
                    Read::Table("item".into()),
                ] {
                    state!(|s: &mut Workspace, _, _| {
                        verify(s);
                        s.read_storage(request.clone());
                        assert!(s.live.storage.waiting());
                    });
                    for _ in 0..120 {
                        if state!(|s: &mut Workspace, _, _| !s.live.storage.waiting()) {
                            break;
                        }
                        wait!(100);
                    }
                    state!(|s: &mut Workspace, _, _| {
                        assert!(!s.live.storage.waiting() && s.live.storage.error.is_none());
                        assert!(s.live.storage.catalog.is_some());
                    });
                    if matches!(request, Read::Table(_)) {
                        state!(|s: &mut Workspace, _, _| {
                            let grid = s.live.storage.grid.as_ref().unwrap();
                            assert_eq!(grid.table.as_deref(), Some("item"));
                            assert_eq!(grid.columns, ["id", "name", "price", "qty"]);
                            assert!(!grid.rows.is_empty());
                        });
                        capture!("storage");
                    }
                }
            }
            state!(|s: &mut Workspace, _, cx| {
                verify(s);
                s.freeze();
                s.show(Page::Reports, cx);
                assert!(s.live.network.exchange.is_none() && s.selected_request.is_none());
                assert!(s.live.storage.catalog.is_none() && s.live.storage.grid.is_none());
            });
            for _ in 0..80 {
                if state!(|s: &mut Workspace, _, _| s.reports.iter().any(|r| r.active)) {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, cx| {
                let id = s.reports.iter().find(|r| r.active).unwrap().id.clone();
                s.open_report(id, cx);
            });
            for _ in 0..80 {
                if state!(|s: &mut Workspace, _, _| s.report.is_some()) {
                    break;
                }
                wait!(100);
            }
            state!(|s: &mut Workspace, _, _| {
                verify(s);
                assert!(s.report.is_some());
            });
            capture!("reports");
            if let Some(path) = std::env::var_os("LIONSCOPE_TEST_APK") {
                state!(|s: &mut Workspace, _, cx| s.open_artifact(path.into(), cx));
                wait!(500);
                state!(|s: &mut Workspace, _, _| {
                    assert!(s.artifact.is_some());
                });
                capture!("artifact");
            }
            // Only for an owned, disposable emulator and dedicated server. Stop and
            // start the synthetic target through the same paths used by the controls.
            if std::env::var("LIONSCOPE_TEST_CYCLE").as_deref() == Ok("sample") {
                let old = state!(|s: &mut Workspace, _, cx| {
                    verify(s);
                    s.show(Page::Performance, cx);
                    s.dialog = Some(crate::workspace::Dialog::Stop);
                    s.live.session.started_at
                });
                capture!("stop-confirmation");
                state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    s.stop();
                });
                for _ in 0..150 {
                    if state!(|s: &mut Workspace, _, _| s.connected() && !s.live.session.active()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    assert!(s.connected() && !s.live.session.active());
                    s.choose_target();
                });
                for _ in 0..100 {
                    if state!(|s: &mut Workspace, _, _| s.live.apps.is_some()) {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    let (device, apps) = s.live.apps.as_ref().expect("missing package list");
                    assert_eq!(device, &target);
                    assert!(
                        apps.iter()
                            .any(|a| a.package_name == "io.github.risyadul.lionscope.sample")
                    );
                    s.filter = "io.github.risyadul.lionscope.sample".into();
                });
                capture!("choose-app");
                state!(|s: &mut Workspace, _, _| s
                    .start(target.clone(), "io.github.risyadul.lionscope.sample".into()));
                for _ in 0..140 {
                    if state!(|s: &mut Workspace, _, _| s.live.session.active()
                        && s.live.session.started_at != old
                        && s.live.session.sdk.as_ref().is_some_and(|sdk| sdk.connected))
                    {
                        break;
                    }
                    wait!(100);
                }
                state!(|s: &mut Workspace, _, _| {
                    verify(s);
                    assert_ne!(old, s.live.session.started_at);
                    assert!(
                        s.live.session.active()
                            && s.live.session.sdk.as_ref().is_some_and(|sdk| sdk.connected)
                    );
                    assert!(s.selected_node.is_none() && s.paused.is_none() && s.mirror.is_none());
                });
                capture!("restarted");
            }
        }
        println!("GPUI visual checks passed");
        cx.update(|_, cx| cx.quit()).unwrap();
    })
    .detach();
}
