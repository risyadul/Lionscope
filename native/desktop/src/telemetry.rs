use crate::{Page, Workspace, ui::*};
use gpui::{prelude::*, *};
use lionscope_core::client::{Span, Thread, Visit};

const GUTTER: f32 = 148.;
const CPU: u32 = 0x2f65de;
const MEMORY: u32 = 0x00917b;
const RENDER: u32 = 0xd97522;
const LABEL: f32 = 12.;

fn readiness(visit: &Visit) -> String {
    ready_time(
        visit.time_to_ready_ms,
        Some(&visit.time_to_ready_confidence),
    )
}

fn at_cursor<T>(
    samples: &std::collections::VecDeque<T>,
    from: f64,
    cursor: f64,
    timestamp: impl Fn(&T) -> f64,
) -> Option<&T> {
    samples.iter().rev().find(|sample| {
        let at = timestamp(sample);
        at >= from && at <= cursor && cursor - at <= 6000.
    })
}

struct Series {
    name: &'static str,
    unit: &'static str,
    value: Option<f64>,
    note: String,
    color: u32,
    points: Vec<(f64, f64)>,
    scale: (f64, f64),
}

// Never bridge a gap where the collector or device was unavailable.
fn segments(points: &[(f64, f64)], from: f64, to: f64, scale: (f64, f64)) -> Vec<Vec<(f32, f32)>> {
    let mut runs: Vec<Vec<(f32, f32)>> = Vec::new();
    let mut previous = f64::NEG_INFINITY;
    for &(at, value) in points {
        if at < from || at > to || !value.is_finite() || !at.is_finite() {
            continue;
        }
        if at < previous || at - previous > 6000. {
            runs.push(vec![]);
        }
        previous = at;
        let x = ((at - from) / (to - from)) as f32;
        let y = 1. - ((value - scale.0) / (scale.1 - scale.0)).clamp(0., 1.) as f32;
        if let Some(run) = runs.last_mut() {
            run.push((x, y));
        }
    }
    runs
}

fn draw_series(
    bounds: Bounds<Pixels>,
    runs: &[Vec<(f32, f32)>],
    color: u32,
    cursor: Option<f32>,
    window: &mut Window,
) {
    let width = bounds.size.width;
    let height = bounds.size.height;
    let origin = bounds.origin;
    if width < px(1.) || height < px(1.) {
        return;
    }
    let pos = |x: f32, y: f32| point(origin.x + width * x, origin.y + height * y);
    for i in 0..=6 {
        window.paint_quad(fill(
            Bounds::new(pos(i as f32 / 6., 0.), size(px(1.), height)),
            rgb(FAINT),
        ));
    }
    for y in [0., 0.5, 1.] {
        window.paint_quad(fill(
            Bounds::new(pos(0., y), size(width, px(1.))),
            rgb(FAINT),
        ));
    }
    for run in runs {
        let Some(&(left, y)) = run.first() else {
            continue;
        };
        let &(right, end) = run.last().unwrap();
        let mut stroke = PathBuilder::stroke(px(1.8));
        let mut area = PathBuilder::fill();
        area.move_to(pos(left, 1.));
        stroke.move_to(pos(left, y));
        for &(x, y) in run {
            stroke.line_to(pos(x, y));
            area.line_to(pos(x, y));
        }
        area.line_to(pos(right, 1.));
        area.close();
        if run.len() > 1 {
            if let Ok(path) = area.build() {
                window.paint_path(path, rgb(color).alpha(0.105));
            }
            if let Ok(path) = stroke.build() {
                window.paint_path(path, rgb(color));
            }
        }
        let p = pos(right, end);
        window.paint_quad(
            fill(
                Bounds::new(point(p.x - px(2.), p.y - px(2.)), size(px(4.), px(4.))),
                rgb(color),
            )
            .corner_radii(px(2.)),
        );
    }
    if let Some(x) = cursor {
        window.paint_quad(fill(
            Bounds::new(pos(x, 0.), size(px(1.), height)),
            rgb(SUB),
        ));
    }
}

impl Workspace {
    pub fn heading(&self, title: &str) -> Div {
        strong(title.to_owned(), 22., TEXT)
            .line_height(px(28.))
            .flex_shrink_0()
    }

    fn series(&self, series: Series, until: f64, from: f64, height: f32, cx: &mut Cx) -> Div {
        let Series {
            name,
            points,
            color,
            value,
            note,
            unit,
            scale,
        } = series;
        let cursor = self.chart_cursor;
        let label = value.map_or_else(
            || "—".into(),
            |v| {
                if name == "Memory" {
                    format!("{v:.0}")
                } else {
                    format!("{v:.1}")
                }
            },
        );
        let runs = segments(&points, from, until, scale);
        let state = self.chart_bounds.clone();
        let plot = div().flex_1().h_full().py(px(12.)).child(
            canvas(
                move |bounds, _, _| state.set(Some(bounds)),
                move |bounds, _, window, _| draw_series(bounds, &runs, color, cursor, window),
            )
            .size_full(),
        );
        row()
            .h(px(height))
            .flex_shrink_0()
            .child(
                col()
                    .w(px(GUTTER))
                    .flex_shrink_0()
                    .gap(px(3.))
                    .child(
                        row()
                            .gap(px(6.))
                            .child(dot(color))
                            .child(strong(name, 12., SUB)),
                    )
                    .child(
                        row()
                            .gap(px(5.))
                            .items_baseline()
                            .child(strong(label, 23., TEXT).line_height(px(27.)))
                            .child(text(unit, 12., SUB)),
                    )
                    .when(height > 86., |e| e.child(text(note, 11., QUIET))),
            )
            .child(
                row()
                    .flex_1()
                    .h_full()
                    .id(name)
                    .on_mouse_move(cx.listener(|s, e: &MouseMoveEvent, _, cx| {
                        if let Some(b) = s.chart_bounds.get()
                            && b.size.width > px(0.)
                        {
                            s.chart_cursor =
                                Some(((e.position.x - b.origin.x) / b.size.width).clamp(0., 1.));
                            cx.notify();
                        }
                    }))
                    .on_hover(cx.listener(|s, hover: &bool, _, cx| {
                        if !hover {
                            s.chart_cursor = None;
                            cx.notify();
                        }
                    }))
                    .child(plot),
            )
            .child(
                col()
                    .justify_between()
                    .items_end()
                    .py(px(4.))
                    .w(px(45.))
                    .h_full()
                    .child(mono(format!("{:.0}", scale.1), 10., QUIET))
                    .child(mono(format!("{:.0}", scale.0), 10., QUIET)),
            )
    }

    pub fn performance(&self, width: f32, window: &Window, cx: &mut Cx) -> Div {
        let samples = self.samples();
        let until = samples.latest();
        let from = until - self.range_secs as f64 * 1000.;
        let compact = width < 740.;
        let ts = from + (until - from) * self.chart_cursor.unwrap_or(1.) as f64;
        let cpu = at_cursor(&samples.cpu, from, ts, |v| v.ts);
        let mem = at_cursor(&samples.memory, from, ts, |v| v.ts);
        let frames = at_cursor(&samples.frames, from, ts, |v| v.ts);
        let mut segments = row()
            .p(px(3.))
            .bg(rgb(SIDE))
            .rounded(px(8.))
            .flex_shrink_0();
        for (secs, label) in [(30, "30s"), (60, "1m"), (300, "5m"), (600, "10m")] {
            let active = self.range_secs == secs;
            segments = segments.child(
                target(("window", secs as usize), label, cx, move |s, _, _| {
                    s.range_secs = secs
                })
                .w(px(if compact { 33. } else { 40. }))
                .h(px(23.))
                .justify_center()
                .rounded(px(6.))
                .when(active, |e| e.bg(rgb(PAPER)).shadow_sm())
                .child(strong(label, 12., if active { TEXT } else { QUIET })),
            );
        }
        let mut head = row()
            .h(px(68.))
            .flex_shrink_0()
            .gap(px(12.))
            .child(self.heading("Performance"))
            .child(spacer())
            .child(segments);
        if !self.example() {
            head = head.child(action(
                "pause",
                if self.paused.is_none() {
                    "Freeze"
                } else {
                    "Resume"
                },
                if self.paused.is_none() {
                    "pause"
                } else {
                    "play"
                },
                cx,
                |s, _, _| s.freeze(),
            ));
        }
        let mut min_mem = f64::MAX;
        let mut max_mem = 0f64;
        let mem_data = samples
            .memory
            .iter()
            .map(|m| {
                let mb = m.total_pss_kb as f64 / 1024.;
                if m.ts >= from {
                    min_mem = min_mem.min(mb);
                    max_mem = max_mem.max(mb);
                }
                (m.ts, mb)
            })
            .collect();
        let mem_low = if min_mem > max_mem {
            0.
        } else {
            ((min_mem * 0.9) / 10.).floor() * 10.
        };
        let mem_high = ((max_mem * 1.1 / 10.).ceil() * 10.).max(mem_low + 10.);
        let fps_max = samples
            .frames
            .iter()
            .filter(|f| f.ts >= from)
            .map(|f| f.fps)
            .fold(60., f64::max);
        let mut plot = col()
            .px(px(if compact { 18. } else { 26. }))
            .flex_shrink_0()
            .child(head);
        let height = ((f32::from(window.viewport_size().height) - 360.) / 3.).clamp(76., 122.);
        for series in [
            Series {
                name: "CPU",
                unit: "%",
                color: CPU,
                value: cpu.map(|v| v.percent),
                note: cpu
                    .map(|c| format!("{} threads", c.threads))
                    .unwrap_or_default(),
                points: samples.cpu.iter().map(|v| (v.ts, v.percent)).collect(),
                scale: (0., 100.),
            },
            Series {
                name: "Memory",
                unit: "MiB",
                color: MEMORY,
                value: mem.map(|v| v.total_pss_kb as f64 / 1024.),
                note: mem
                    .map(|m| format!("PSS · {} MiB Java", m.java_heap_kb / 1024))
                    .unwrap_or_default(),
                points: mem_data,
                scale: (mem_low, mem_high),
            },
            Series {
                name: "Rendering",
                unit: "FPS",
                color: RENDER,
                value: frames.map(|v| v.fps),
                note: frames
                    .map(|f| format!("p90 · {:.1} ms", f.p90_ms))
                    .unwrap_or_default(),
                points: samples.frames.iter().map(|v| (v.ts, v.fps)).collect(),
                scale: (0., (fps_max / 15.).ceil() * 15.),
            },
        ] {
            plot = plot.child(self.series(series, until, from, height, cx));
        }
        let mut axis = row().flex_1().justify_between();
        for i in (0..=6).rev() {
            let t = self.range_secs * i / 6;
            axis = axis.child(mono(
                if i == 0 {
                    if self.paused.is_some() || self.example() || !self.live.session.active() {
                        "End".into()
                    } else {
                        "Now".into()
                    }
                } else if t % 60 == 0 {
                    format!("−{}m", t / 60)
                } else {
                    format!("−{t}s")
                },
                10.,
                QUIET,
            ));
        }
        let cursor = self
            .chart_cursor
            .map(|x| clock(from + x as f64 * (until - from)));
        plot = plot.child(
            row()
                .h(px(27.))
                .mb(px(8.))
                .pr(px(42.))
                .child(mono(cursor.unwrap_or_else(|| "".into()), 11., BLUE).w(px(GUTTER)))
                .child(axis),
        );
        let mut tabs = row()
            .h(px(46.))
            .px(px(22.))
            .gap(px(18.))
            .flex_shrink_0()
            .border_y_1()
            .border_color(rgb(LINE))
            .bg(rgb(SOFT));
        for (i, page) in [Page::Visits, Page::Logs, Page::Stalls]
            .into_iter()
            .enumerate()
        {
            if !self.available(page) {
                continue;
            }
            let active = self.bottom == page;
            let n = match page {
                Page::Visits => self.visits.len(),
                Page::Logs => samples.logs.len(),
                _ => samples.stalls.len(),
            };
            tabs = tabs.child(
                target(("tab", i), page.title(), cx, move |s, _, _| s.bottom = page)
                    .gap(px(6.))
                    .h_full()
                    .when(active, |e| e.border_b_2().border_color(rgb(BLUE)))
                    .child(strong(page.title(), 12., if active { BLUE } else { SUB }))
                    .child(mono(n.to_string(), 11., QUIET)),
            );
        }
        tabs = tabs.child(spacer()).child(
            target("expand-panel", "Open full view", cx, |s, _, cx| {
                s.show(s.bottom, cx)
            })
            .gap(px(5.))
            .child(text("Open", 12., BLUE))
            .child(icon("arrow-up-right", 14., BLUE)),
        );
        let table = match self.bottom {
            Page::Visits => self.visits_table(width, cx),
            Page::Logs => self.logs(true, cx),
            _ => self.stalls(true, cx),
        };
        col()
            .flex_1()
            .child(plot)
            .child(tabs)
            .child(table)
            .child(self.footer())
    }

    pub fn footer(&self) -> Div {
        let session = &self.live.session;
        let mut bar = row()
            .h(px(30.))
            .px(px(18.))
            .gap(px(14.))
            .flex_shrink_0()
            .border_t_1()
            .border_color(rgb(LINE))
            .bg(rgb(SOFT));
        if self.example() {
            return bar.child(text("Example data · no device connected", 11., SUB));
        }
        if self.paused.is_some() && self.page != Page::Inspector {
            bar = bar.child(strong("View frozen", 11., ORANGE));
        }
        if let Some(pid) = session.pid {
            bar = bar.child(mono(format!("PID {pid}"), 11., SUB));
        }
        if let Some(sdk) = &session.sdk
            && sdk.connected
        {
            bar = bar
                .child(text(
                    format!("SDK {}", sdk.sdk_version.as_deref().unwrap_or("linked")),
                    11.,
                    TEAL,
                ))
                .when_some(sdk.api_level, |e, api| {
                    e.child(text(format!("API {api}"), 11., SUB))
                });
        } else {
            bar = bar.child(text(
                if self.direct() {
                    if session.active() {
                        "Direct ADB · in memory"
                    } else {
                        "Direct ADB · stopped"
                    }
                } else if session.active() {
                    "ADB only"
                } else {
                    "Session stopped"
                },
                11.,
                SUB,
            ));
        }
        let since = session
            .started_at
            .map(|start| (self.samples().latest() - start as f64).max(0.));
        bar.child(spacer()).child(mono(format_ms(since), 11., SUB))
    }

    fn visits_table(&self, width: f32, cx: &mut Cx) -> Div {
        if self.visits.is_empty() {
            return empty(
                "chart-no-axes-gantt",
                "No screen visits yet",
                "Visits appear when the app’s debug SDK reports a screen. ADB metrics remain available.",
            );
        }
        let compact = width < 720.;
        let head = row()
            .h(px(30.))
            .flex_shrink_0()
            .px(px(24.))
            .gap(px(12.))
            .border_b_1()
            .border_color(rgb(FAINT))
            .child(text("Screen", 11., QUIET).w(px(165.)))
            .child(text("Ready", 11., QUIET).w(px(82.)))
            .when(!compact, |e| {
                e.child(text("Duration", 11., QUIET).w(px(92.)))
            })
            .child(text("Spans", 11., QUIET).w(px(48.)))
            .child(text("Summary", 11., QUIET).flex_1());
        col().flex_1().child(head).child(
            uniform_list(
                "recent-visits",
                self.visits.len(),
                cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                    range
                        .filter_map(|i| {
                            let v = s.visits.get(i)?;
                            let id = v.id;
                            Some(
                                target(
                                    ("recent", i),
                                    v.screen.name.clone(),
                                    cx,
                                    move |s, _, cx| s.visit(id, cx),
                                )
                                .w_full()
                                .h(px(36.))
                                .gap(px(12.))
                                .px(px(24.))
                                .border_b_1()
                                .border_color(rgb(FAINT))
                                .hover(|e| e.bg(rgb(SOFT)))
                                .child(strong(v.screen.name.clone(), LABEL, TEXT).w(px(165.)))
                                .child(mono(readiness(v), LABEL, TEXT).w(px(82.)))
                                .when(!compact, |e| {
                                    e.child(mono(format_ms(v.duration_ms), LABEL, SUB).w(px(92.)))
                                })
                                .child(mono(v.span_count.to_string(), LABEL, SUB).w(px(48.)))
                                .child(text(v.headline.clone(), LABEL, SUB).flex_1())
                                .child(icon(
                                    "chevron-right",
                                    14.,
                                    QUIET,
                                )),
                            )
                        })
                        .collect()
                }),
            )
            .min_h_0()
            .flex_1(),
        )
    }
}

fn short_step(span: &Span) -> &str {
    let name = &span.name;
    if !matches!(span.kind.as_str(), "method" | "compose") {
        return name;
    }
    // Retain the owning class and method instead of a repeated package prefix.
    let path = name.split_once('(').map_or(name.as_str(), |(path, _)| path);
    let label = path
        .rmatch_indices('.')
        .nth(1)
        .map_or(path, |(i, _)| &path[i + 1..]);
    if span.kind == "compose" {
        label.trim_end()
    } else {
        &name[path.len() - label.len()..]
    }
}

fn ordered_steps(spans: &[Span], main_only: bool, longest: bool) -> Vec<usize> {
    let mut visible = spans
        .iter()
        .enumerate()
        .filter(|(_, s)| !main_only || matches!(&s.thread,Thread::Name(name) if name=="main"))
        .map(|(i, _)| i)
        .collect::<Vec<_>>();
    if longest {
        visible.sort_by(|&a, &b| {
            spans[b]
                .duration_ms
                .unwrap_or(-1.)
                .total_cmp(&spans[a].duration_ms.unwrap_or(-1.))
        });
    }
    visible
}

fn span_color(kind: &str) -> u32 {
    match kind {
        "api" => CPU,
        "db" => 0x9259b5,
        "inflate" | "compose" => MEMORY,
        "image" => RENDER,
        _ => 0x647895,
    }
}

fn extent(spans: &[lionscope_core::client::Span], selected: Option<u64>, zoom: f32) -> (f64, f64) {
    let mut min = 0f64;
    let mut max = 1f64;
    let mut center = None;
    for span in spans {
        if let (Some(start), Some(duration)) = (span.start_offset_ms, span.duration_ms) {
            if !start.is_finite()
                || !duration.is_finite()
                || duration < 0.
                || start.abs() > 1e12
                || duration > 1e12
            {
                continue;
            }
            min = min.min(start);
            max = max.max(start + duration);
            if selected == Some(span.seq_id) {
                center = Some(start + duration / 2.);
            }
        }
    }
    let width = (max - min) / zoom.clamp(1., 1_048_576.) as f64;
    let left = (center.unwrap_or(min) - width / 2.)
        .max(min)
        .min(max - width);
    (left, left + width)
}

fn pixel_bar(start: f32, width: f32, track: f32) -> (f32, f32) {
    // Preserve even subpixel spans at the right edge of long recordings.
    let width = (width * track).max(2.5).min(track);
    ((start * track).min(track - width).max(0.), width)
}

fn axis_label(t: f64) -> String {
    if t.abs() > 10000. {
        format!("{:.3} s", t / 1000.)
    } else {
        format_ms(Some(t))
    }
}

fn position(start: f64, duration: f64, range: (f64, f64)) -> Option<(f32, f32)> {
    let (min, max) = range;
    if duration < 0. || start > max || start + duration < min || max <= min {
        return None;
    }
    let left = ((start - min) / (max - min)).clamp(0., 1.);
    let right = ((start + duration - min) / (max - min)).clamp(0., 1.);
    Some((left as f32, (right - left).max(0.) as f32))
}

impl Workspace {
    pub fn waterfall(&self, width: f32, cx: &mut Cx) -> Div {
        let mut body = col()
            .flex_1()
            .child(
                row()
                    .h(px(68.))
                    .flex_shrink_0()
                    .gap(px(9.))
                    .px(px(22.))
                    .child(self.heading("Screen visits"))
                    .child(spacer())
                    .child(self.search("Filter screens", cx).w(px(186.)))
                    .when(!self.example(), |e| {
                        e.child(tool(
                            "visits-refresh",
                            "Refresh visits",
                            "refresh-cw",
                            cx,
                            |s, _, cx| {
                                if let Some(id) = s.selected_visit {
                                    s.visit(id, cx);
                                } else {
                                    s.show(Page::Visits, cx);
                                }
                            },
                        ))
                    }),
            )
            .child(rule());
        if self.visits.is_empty() {
            return body
                .child(self.visits_table(width, cx))
                .child(self.footer());
        }
        let mut list = col()
            .id("visit-picker")
            .w(px(if width < 740. { 164. } else { 222. }))
            .flex_shrink_0()
            .px(px(9.))
            .py(px(12.))
            .gap(px(5.))
            .h_full()
            .overflow_y_scroll()
            .bg(rgb(SOFT))
            .border_r_1()
            .border_color(rgb(LINE));
        let needle = self.filter.to_lowercase();
        let mut count = 0;
        for (i, v) in self.visits.iter().enumerate() {
            if !v.screen.name.to_lowercase().contains(&needle) {
                continue;
            }
            count += 1;
            let id = v.id;
            let active = Some(id) == self.selected_visit;
            list = list.child(
                target(("visit", i), v.screen.name.clone(), cx, move |s, _, cx| {
                    s.visit(id, cx)
                })
                .p(px(10.))
                .rounded(px(7.))
                .flex_shrink_0()
                .hover(|e| e.bg(rgb(LINE)))
                .when(active, |e| e.bg(rgb(TINT)))
                .child(
                    col()
                        .gap(px(4.))
                        .w_full()
                        .child(strong(
                            v.screen.name.clone(),
                            13.,
                            if active { BLUE } else { TEXT },
                        ))
                        .child(
                            row()
                                .gap(px(5.))
                                .child(mono(format!("#{id}"), 11., QUIET))
                                .child(spacer())
                                .child(mono(readiness(v), 11., SUB)),
                        ),
                ),
            );
        }
        if count == 0 {
            list = list.child(text("No matches", 12., SUB).px(px(12.)));
        }
        let mut pane = col().h_full().flex_1();
        if let Some(v) = self
            .visits
            .iter()
            .find(|v| Some(v.id) == self.selected_visit)
        {
            pane = pane.child(
                col()
                    .px(px(18.))
                    .py(px(14.))
                    .gap(px(5.))
                    .flex_shrink_0()
                    .child(
                        row()
                            .gap(px(9.))
                            .child(strong(v.screen.name.clone(), 16., TEXT))
                            .child(mono(format!("#{}", v.id), 12., QUIET))
                            .child(spacer())
                            .child(strong(format!("Ready {}", readiness(v)), 13., TEAL)),
                    )
                    .child(text(v.headline.clone(), 12., SUB)),
            );
        }
        let Some(timeline) = self
            .timeline
            .as_ref()
            .filter(|t| Some(t.visit.id) == self.selected_visit)
        else {
            return body
                .child(row().flex_1().min_h_0().child(list).child(pane.child(empty(
                    "chart-no-axes-gantt",
                    if self.loading.active(Page::Visits) {
                        "Loading waterfall…"
                    } else {
                        "Select a visit"
                    },
                    "",
                ))))
                .child(self.footer());
        };
        let spans = &timeline.spans;
        if timeline.has_more || !self.cursors.is_empty() {
            let paging = self.loading.active(Page::Visits);
            let mut pages = row()
                .h(px(34.))
                .flex_shrink_0()
                .px(px(15.))
                .gap(px(8.))
                .bg(rgb(SOFT))
                .child(text(
                    format!(
                        "Page {}  ·  {} of {} spans",
                        self.cursors.len() + 1,
                        spans.len(),
                        timeline.total_spans
                    ),
                    12.,
                    SUB,
                ))
                .child(spacer());
            if paging {
                pages = pages.child(text("Loading…", 11., QUIET));
            } else {
                if !self.cursors.is_empty() {
                    pages = pages.child(
                        action("step-prev", "Previous", "chevron-left", cx, |s, _, cx| {
                            s.turn_page(false, cx)
                        })
                        .h(px(25.)),
                    );
                }
                if timeline.has_more && timeline.next_cursor.is_some() {
                    pages = pages.child(
                        action("step-next", "Next", "chevron-right", cx, |s, _, cx| {
                            s.turn_page(true, cx)
                        })
                        .h(px(25.)),
                    );
                }
            }
            pane = pane.child(pages);
        }
        if spans.is_empty() {
            pane=pane.child(empty("chart-no-axes-gantt","No spans for this visit","Enable screen timeline instrumentation in the debug build to capture individual steps."));
        } else {
            let range = extent(spans, self.selected_span, self.zoom);
            let order = ordered_steps(spans, self.main_only, self.longest_first);
            let visible = order.len();
            let label_width = if width < 840. { 119. } else { 210. };
            pane = pane
                .child(rule())
                .child(
                    row()
                        .h(px(40.))
                        .px(px(15.))
                        .gap(px(6.))
                        .flex_shrink_0()
                        .when(width >= 780., |e| e.child(strong("Waterfall", 13., TEXT)))
                        .child(text(
                            if visible == 1 {
                                "1 span".into()
                            } else {
                                format!("{visible} spans")
                            },
                            12.,
                            SUB,
                        ))
                        .child(spacer())
                        .child(action(
                            "threads",
                            if self.main_only {
                                "Main only"
                            } else {
                                "All threads"
                            },
                            "",
                            cx,
                            |s, _, _| {
                                s.main_only = !s.main_only;
                                s.selected_span = None;
                                s.zoom = 1.;
                            },
                        ))
                        .child(action(
                            "step-order",
                            if self.longest_first {
                                "Longest"
                            } else {
                                "By start"
                            },
                            "",
                            cx,
                            |s, _, _| s.longest_first = !s.longest_first,
                        ))
                        .child(tool("zoom-out", "Zoom out", "zoom-out", cx, |s, _, _| {
                            s.zoom = (s.zoom / 2.).max(1.)
                        }))
                        .child(
                            target("reset-scale", "Reset zoom", cx, |s, _, _| s.zoom = 1.)
                                .child(mono(format!("{:.0}×", self.zoom), 12., SUB)),
                        )
                        .child(tool(
                            "zoom-in",
                            "Zoom in around selection",
                            "zoom-in",
                            cx,
                            |s, _, _| s.zoom = (s.zoom * 2.).min(1_048_576.),
                        )),
                )
                .child(
                    row()
                        .h(px(30.))
                        .flex_shrink_0()
                        .bg(rgb(SOFT))
                        .px(px(18.))
                        .gap(px(10.))
                        .child(text("Step", 11., QUIET).w(px(label_width)))
                        .child(
                            row()
                                .flex_1()
                                .justify_between()
                                .child(mono(axis_label(range.0), 10., QUIET))
                                .child(mono(axis_label(range.1), 10., QUIET)),
                        )
                        .child(text("Duration", 11., QUIET).w(px(73.)).text_right()),
                )
                .child(
                    uniform_list(
                        (
                            "spans",
                            self.cursors.len() * 4
                                + usize::from(self.main_only) * 2
                                + usize::from(self.longest_first),
                        ),
                        visible,
                        cx.processor(move |s, rows: std::ops::Range<usize>, _, cx| {
                            rows.filter_map(|i| {
                                let span = s.timeline.as_ref()?.spans.get(*order.get(i)?)?;
                                let key = span.seq_id;
                                let color = span_color(&span.kind);
                                let pos = span
                                    .start_offset_ms
                                    .zip(span.duration_ms)
                                    .and_then(|(at, duration)| position(at, duration, range));
                                let track = canvas(
                                    |_, _, _| {},
                                    move |b, _, window, _| {
                                        let width = f32::from(b.size.width);
                                        if width <= 0. {
                                            return;
                                        }
                                        window.paint_quad(fill(
                                            Bounds::new(
                                                point(b.origin.x + b.size.width * 0.5, b.origin.y),
                                                size(px(1.), b.size.height),
                                            ),
                                            rgb(LINE),
                                        ));
                                        if let Some((start, fraction)) = pos {
                                            let (x, w) = pixel_bar(start, fraction, width);
                                            window.paint_quad(
                                                fill(
                                                    Bounds::new(
                                                        point(
                                                            b.origin.x + px(x),
                                                            b.origin.y + px(10.),
                                                        ),
                                                        size(px(w), px(12.)),
                                                    ),
                                                    rgb(color),
                                                )
                                                .corner_radii(px(2.)),
                                            );
                                        }
                                    },
                                )
                                .flex_1()
                                .h_full();
                                Some(
                                    target(("span", i), span.name.clone(), cx, move |s, _, _| {
                                        s.selected_span = Some(key)
                                    })
                                    .w_full()
                                    .h(px(33.))
                                    .px(px(18.))
                                    .gap(px(10.))
                                    .border_b_1()
                                    .border_color(rgb(FAINT))
                                    .when(s.selected_span == Some(key), |e| e.bg(rgb(TINT)))
                                    .hover(|e| e.bg(rgb(SIDE)))
                                    .child(
                                        row()
                                            .w(px(label_width))
                                            .gap(px(7.))
                                            .child(dot(color))
                                            .child(
                                                text(short_step(span).to_owned(), 12., TEXT)
                                                    .text_ellipsis_middle(),
                                            ),
                                    )
                                    .child(track)
                                    .child(
                                        mono(format_ms(span.duration_ms), 11., SUB)
                                            .w(px(73.))
                                            .text_right(),
                                    ),
                                )
                            })
                            .collect()
                        }),
                    )
                    .flex_1()
                    .min_h_0(),
                );
            if visible == 0 {
                pane = pane.child(
                    text("No main-thread steps. Switch to All threads.", 12., SUB)
                        .px(px(18.))
                        .py(px(12.)),
                );
            } else if let Some(span) = spans.iter().find(|s| Some(s.seq_id) == self.selected_span) {
                let thread = match &span.thread {
                    Thread::Name(n) => n.clone(),
                    Thread::Id(id) => format!("Thread {id}"),
                };
                pane = pane.child(
                    crate::panels::detail(
                        short_step(span).to_string(),
                        |s| s.selected_span = None,
                        cx,
                    )
                    .when(short_step(span) != span.name || span.name.len() > 48, |e| {
                        e.child(
                            col()
                                .id("full-step")
                                .max_h(px(80.))
                                .overflow_y_scroll()
                                .child(crate::panels::wrapped(span.name.clone())),
                        )
                    })
                    .when_some(span.duration_ms, |el, duration| {
                        let all = extent(spans, None, 1.);
                        let focus = ((all.1 - all.0) / (duration * 3.).max(1.))
                            .clamp(1., 1_048_576.) as f32;
                        el.child(
                            target("focus-span", "Fit selected span", cx, move |s, _, _| {
                                s.zoom = if s.zoom == focus { 1. } else { focus }
                            })
                            .child(strong(
                                if self.zoom == focus {
                                    "Show all steps"
                                } else {
                                    "Fit selected step"
                                },
                                12.,
                                BLUE,
                            )),
                        )
                    })
                    .child(text(
                        format!(
                            "{}  ·  {}  ·  {}  ·  {}",
                            span.kind, thread, span.confidence, span.attribution
                        ),
                        12.,
                        SUB,
                    ))
                    .child(mono(
                        format!(
                            "{}   Start {}   Duration {}",
                            span.lib,
                            format_ms(span.start_offset_ms),
                            format_ms(span.duration_ms)
                        ),
                        11.,
                        SUB,
                    )),
                );
            } else {
                pane = pane.child(
                    text(
                        "Select a step to inspect its thread and timing.",
                        12.,
                        QUIET,
                    )
                    .px(px(18.))
                    .py(px(12.)),
                );
            }
        }
        body = body.child(row().flex_1().min_h_0().child(list).child(pane));
        body.child(self.footer())
    }
}

#[cfg(test)]
mod tests {
    use super::{extent, position, segments};
    #[test]
    fn subpixel_steps_stay_on_the_axis() {
        assert_eq!(super::pixel_bar(0.99999, 0.000001, 500.), (497.5, 2.5));
        assert_eq!(super::pixel_bar(0.25, 0.5, 100.), (25., 50.));
    }
    #[test]
    fn labels_keep_method_names_and_sorting_does_not_rekey_selection() {
        let mut timeline = crate::demo::timeline(&crate::demo::visits()[0]);
        timeline.spans[0].name = "org.example.Cart.bind(org.example.Row)".into();
        assert_eq!(
            super::short_step(&timeline.spans[0]),
            "Cart.bind(org.example.Row)"
        );
        assert_eq!(super::short_step(&timeline.spans[3]), "GET /v2/items");
        assert_eq!(super::ordered_steps(&timeline.spans, false, true)[0], 3);
        let main = super::ordered_steps(&timeline.spans, true, false);
        assert_eq!(main, vec![0, 1, 5, 7]);
    }
    #[test]
    fn hover_uses_the_same_sample_for_notes_and_values_and_clears_gaps() {
        let samples = std::collections::VecDeque::from([(2100., 24., 20), (10900., 42., 35)]);
        assert_eq!(
            super::at_cursor(&samples, 100., 2200., |p| p.0),
            Some(&(2100., 24., 20))
        );
        assert_eq!(super::at_cursor(&samples, 100., 10300., |p| p.0), None);
        assert_eq!(super::at_cursor(&samples, 2150., 2200., |p| p.0), None);
        assert_eq!(
            super::at_cursor(&samples, 100., 10900., |p| p.0),
            Some(&(10900., 42., 35))
        );
    }
    #[test]
    fn chart_uses_one_clock_and_breaks_on_missing_data() {
        let runs = segments(
            &[(1., 0.), (500., 10.), (1500., 20.), (9500., 5.)],
            500.,
            10500.,
            (0., 10.),
        );
        assert_eq!(runs, vec![vec![(0., 0.), (0.1, 0.)], vec![(0.9, 0.5)]]);
    }
    #[test]
    fn clip_both_sides_of_a_zoomed_window() {
        assert_eq!(position(-50., 80., (0., 100.)), Some((0., 0.3)));
        assert_eq!(position(80., 50., (0., 100.)), Some((0.8, 0.2)));
        assert_eq!(position(110., 20., (0., 100.)), None);
        let timeline = crate::demo::timeline(&crate::demo::visits()[0]);
        let (lo, hi) = extent(&timeline.spans, Some(7), 4.);
        assert_eq!(hi, 842.);
        assert!((hi - lo - 210.5).abs() < 0.01);
    }
}
