//! A deterministic, disconnected example. Never mixed with a device or persisted as a report.
use lionscope_core::{client::*, live::*};
const END: f64 = 1_750_001_400_000.;
const SCREENS: [&str; 7] = [
    "Checkout",
    "Delivery options",
    "Cart",
    "Product details",
    "Browse",
    "Search",
    "Home",
];

pub fn session() -> Live {
    let mut live = Live {
        session: Session {
            status: "idle".into(),
            serial: Some("example".into()),
            package_name: Some("com.example.shop".into()),
            started_at: Some(END as u64 - 600_000),
            ..Default::default()
        },
        ..Default::default()
    };
    let s = &mut live.samples;
    for i in 0..=600 {
        let t = i as f64;
        let ts = END - (600. - t) * 1000.;
        let noise = (t * 1.27).sin() * (t * 0.37).cos();
        let pulse = ((t * 0.34).cos().max(0.)).powf(3.);
        let load = (0.22 + 0.11 * noise + 0.47 * pulse + 0.12 * (t * 0.75).cos()).max(0.03);
        s.cpu.push_back(Cpu {
            ts,
            percent: load * 75.,
            threads: 36 + (load * 20.) as u32,
        });
        let pss = 184. + (t % 31.) * 0.65 + noise * 1.6 + 10. * (t * 0.14).cos();
        s.memory.push_back(Memory {
            ts,
            total_pss_kb: (pss * 1024.) as u64,
            java_heap_kb: 62000,
            native_heap_kb: 39500,
        });
        let fps = 60. - load.powf(3.) * 47. - noise.abs() * 3.;
        s.frames.push_back(Frames {
            ts,
            fps,
            frame_count: fps as u32,
            jank_count: ((60. - fps) * 0.55) as u32,
            p90_ms: 11. + load * 9.,
        });
        s.logs.push_back(Log {
            ts,
            level: if i % 13 == 0 { "W" } else { "I" }.into(),
            tag: if i % 13 == 0 {
                "Choreographer"
            } else {
                "Storefront"
            }
            .into(),
            message: if i % 13 == 0 {
                "Late frame during layout".into()
            } else {
                format!("Bound item {} in {:.1} ms", i, load * 16.)
            },
            pid: 720,
            tid: 721,
        });
        if i % 12 == 0 {
            s.http.push_back(Request {
                id: i,
                ts,
                method: "GET".into(),
                url: format!("https://shop.example.test/v2/products/{}", i + 32),
                status: Some(if i % 84 == 0 { 404 } else { 200 }),
                state: "complete".into(),
                duration_ms: Some(29. + load * 230.),
                response_size: Some(14362 + i),
                screen: Some("Browse".into()),
            });
        }
        if i % 71 == 0 {
            s.stalls.push_back(Stall {
                ts,
                duration_ms: 130. + load * 220.,
                screen: Some("Browse".into()),
                debugger: false,
                frames: vec![StackFrame {
                    class_name: "com.example.shop.Catalog".into(),
                    method: "bindRow".into(),
                    line: Some(72),
                    file: Some("Catalog.kt".into()),
                }],
            });
        }
    }
    live.inspection = Some(Inspection {
        package_name: Some("com.example.shop".into()),
        display: None,
        id: "example".into(),
        serial: "example".into(),
        source: "Example".into(),
        truncated: false,
        nodes: [
            "CheckoutActivity",
            "Column",
            "Cart summary",
            "Delivery address",
            "Payment",
            "Place order",
        ]
        .into_iter()
        .enumerate()
        .map(|(id, name)| Node {
            id: id as u32,
            parent: match id {
                0 => None,
                1 => Some(0),
                _ => Some(1),
            },
            class_name: match id {
                0 | 1 => name,
                5 => "Button",
                _ => "Text",
            }
            .into(),
            resource_id: None,
            visible_bounds: None,
            alpha: None,
            composable: None,
            bounds: [0, id as i32 * 126, 1080, 126 + id as i32 * 126],
            text: (id > 1).then(|| name.into()),
            content_description: None,
            visibility: "visible".into(),
            clickable: Some(id == 5),
        })
        .collect(),
    });
    live
}

pub fn visits() -> Vec<Visit> {
    SCREENS
        .into_iter()
        .enumerate()
        .map(|(i, name)| Visit {
            id: 7 - i as u64,
            screen: ScreenName { name: name.into() },
            enter_ts: END - 8000. * (i + 1) as f64,
            duration_ms: Some(8000.),
            time_to_ready_ms: Some([842., 563., 372., 1152., 451., 201., 680.][i]),
            time_to_ready_confidence: if i == 2 { "approximate" } else { "measured" }.into(),
            span_count: 8,
            headline: [
                "4 requests · 2 late frames",
                "1 request · no late frames",
                "Local data · 1 late frame",
                "2 requests · 6 late frames",
                "2 requests · 1 late frame",
                "Local results · no late frames",
                "3 requests · 2 late frames",
            ][i]
                .into(),
        })
        .collect()
}

pub fn timeline(visit: &Visit) -> Timeline {
    let scale = visit.time_to_ready_ms.unwrap() / 842.;
    let spans = [
        ("method", "onCreate", 0., 72.),
        ("inflate", "Content layout", 48., 121.),
        ("db", "Read cached items", 108., 103.),
        ("api", "GET /v2/items", 178., 418.),
        ("api", "GET /v2/profile", 225., 246.),
        ("method", "Map response", 596., 57.),
        ("image", "Decode thumbnails", 640., 101.),
        ("compose", "Render content", 723., 119.),
    ]
    .into_iter()
    .enumerate()
    .map(|(i, (kind, name, start, duration))| Span {
        seq_id: i as u64,
        kind: kind.into(),
        name: name.into(),
        lib: "com.example.shop".into(),
        thread: if matches!(kind, "api" | "db" | "image") {
            Thread::Id(42 + i as u64)
        } else {
            Thread::Name("main".into())
        },
        start_offset_ms: Some(start * scale),
        duration_ms: Some(duration * scale),
        confidence: "measured".into(),
        attribution: "causal".into(),
    })
    .collect();
    Timeline {
        visit: TimelineVisit {
            id: visit.id,
            enter_ts: visit.enter_ts,
            duration_ms: visit.duration_ms,
        },
        spans,
        total_spans: 8,
        has_more: false,
        next_cursor: None,
    }
}
