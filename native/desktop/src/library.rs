use crate::{Workspace, ui::*};
use gpui::{prelude::*, *};
use lionscope_core::artifacts::Artifact;

fn property(name: &'static str, value: impl ToString) -> Div {
    row()
        .h(px(38.))
        .px(px(20.))
        .gap(px(12.))
        .border_b_1()
        .border_color(rgb(FAINT))
        .flex_shrink_0()
        .child(text(name, 12., SUB).w(px(168.)))
        .child(mono(value.to_string(), 13., TEXT).flex_1())
}

impl Workspace {
    pub fn artifacts(&self, cx: &mut Cx) -> Div {
        let mut panel = col()
            .flex_1()
            .child(
                row()
                    .px(px(22.))
                    .h(px(68.))
                    .flex_shrink_0()
                    .child(self.heading("Artifacts"))
                    .child(spacer())
                    .child(primary(
                        "choose-artifact",
                        "Open file",
                        "folder-open",
                        cx,
                        |s, _, cx| s.choose_file(cx),
                    )),
            )
            .child(rule());
        let Some((name, file)) = &self.artifact else {
            return panel.child(empty("file-box",if self.busy{"Analyzing file…"}else{"Drop an Android build or heap dump"},"Open an APK, AAB, JAR, AAR or HPROF file up to 512 MiB. Analysis runs locally without a device or server."));
        };
        panel = panel.child(
            row()
                .px(px(22.))
                .h(px(52.))
                .flex_shrink_0()
                .gap(px(10.))
                .bg(rgb(SOFT))
                .child(icon("file-box", 18., BLUE))
                .child(strong(name.clone(), 15., TEXT))
                .child(spacer())
                .child(text("Local file", 12., SUB)),
        );
        match file {
            Artifact::Hprof(h) => {
                panel=panel.child(col().id("heap").overflow_y_scroll().flex_1()
                    .child(property("Format",format!("HPROF {}",h.version)))
                    .child(property("Profile scan",if h.complete{"Complete"}else{"Partial · scan timed out"}))
                    .child(property("Object ID size",format!("{} bytes",h.id_size)))
                    .child(property("Timestamp (Unix ms)",h.timestamp_ms))
                    .child(property("Heap payload",bytes(h.heap_dump_bytes)))
                    .child(property("Class load records",h.load_class_count))
                    .child(property("String records",h.utf8_count))
                    .child(div().p(px(20.)).text_color(rgb(SUB)).child("These counts describe file records. They do not measure retained objects or establish a leak.")));
            }
            Artifact::Archive(a) => {
                let mut table = col().flex_1().id("archive").overflow_y_scroll();
                let largest = a.largest.first().map_or(1, |e| e.compressed_bytes.max(1)) as f32;
                for entry in &a.largest {
                    table = table.child(
                        row()
                            .h(px(34.))
                            .flex_shrink_0()
                            .px(px(22.))
                            .gap(px(12.))
                            .border_b_1()
                            .border_color(rgb(FAINT))
                            .child(
                                mono(entry.name.clone(), 11., TEXT)
                                    .flex_1()
                                    .text_ellipsis_middle(),
                            )
                            .child(
                                div()
                                    .w(relative(0.24))
                                    .h(px(7.))
                                    .rounded(px(2.))
                                    .bg(rgb(FAINT))
                                    .child(
                                        div()
                                            .h_full()
                                            .rounded(px(2.))
                                            .w(relative(entry.compressed_bytes as f32 / largest))
                                            .bg(rgb(BLUE)),
                                    ),
                            )
                            .child(
                                mono(bytes(entry.compressed_bytes), 11., TEXT)
                                    .w(px(85.))
                                    .text_right(),
                            )
                            .child(
                                mono(bytes(entry.uncompressed_bytes), 11., SUB)
                                    .w(px(85.))
                                    .text_right(),
                            ),
                    );
                }
                panel = panel
                    .child(
                        row()
                            .h(px(62.))
                            .flex_shrink_0()
                            .px(px(22.))
                            .gap(px(18.))
                            .child(strong(bytes(a.bytes), 21., TEXT).line_height(px(28.)))
                            .child(text(
                                format!(
                                    "{} files   ·   {} DEX   ·   {} native libraries",
                                    a.files, a.dex_files, a.libraries
                                ),
                                13.,
                                SUB,
                            )),
                    )
                    .child(
                        row()
                            .h(px(32.))
                            .flex_shrink_0()
                            .bg(rgb(SOFT))
                            .px(px(22.))
                            .gap(px(12.))
                            .child(
                                strong(format!("Largest entries ({})", a.largest.len()), 12., SUB)
                                    .flex_1(),
                            )
                            .child(text("Packed", 11., SUB).w(px(85.)).text_right())
                            .child(text("Original", 11., SUB).w(px(85.)).text_right()),
                    )
                    .child(table)
                    .child(property(
                        "All entries",
                        format!(
                            "{} packed    {} original",
                            bytes(a.compressed_bytes),
                            bytes(a.uncompressed_bytes)
                        ),
                    ));
            }
        }
        panel
    }

    pub fn report_panel(&self, cx: &mut Cx) -> Div {
        let mut body = col()
            .flex_1()
            .child(
                row()
                    .h(px(68.))
                    .flex_shrink_0()
                    .px(px(22.))
                    .gap(px(10.))
                    .child(self.heading("Reports"))
                    .child(spacer())
                    .child(self.search("Filter recordings", cx).w(px(190.)))
                    .when(self.connected(), |e| {
                        e.child(action(
                            "refresh-reports",
                            "Refresh",
                            "refresh-cw",
                            cx,
                            |s, _, cx| s.load_reports(cx),
                        ))
                    }),
            )
            .child(rule());
        if self.reports.is_empty() {
            return body.child(empty("folders",if self.busy{"Loading recordings…"}else{"No recordings"},"The local server records profiling sessions. Connect to a server with recording enabled to review one here."));
        }
        let needle = self.filter.to_lowercase();
        let mut list = col()
            .id("reports")
            .w(relative(0.34))
            .max_w(px(350.))
            .min_w(px(180.))
            .bg(rgb(SOFT))
            .p(px(9.))
            .h_full()
            .gap(px(6.))
            .overflow_y_scroll()
            .border_r_1()
            .border_color(rgb(LINE));
        let mut count = 0;
        for (i, r) in self.reports.iter().enumerate() {
            if !needle.is_empty()
                && !r.title.to_lowercase().contains(&needle)
                && !r.header.app.package_name.to_lowercase().contains(&needle)
            {
                continue;
            }
            count += 1;
            let id = r.id.clone();
            let active = self
                .report
                .as_ref()
                .is_some_and(|item| item.header.id == id);
            list = list.child(
                target(("report", i), r.title.clone(), cx, move |s, _, cx| {
                    s.open_report(id.clone(), cx)
                })
                .flex_shrink_0()
                .p(px(11.))
                .rounded(px(8.))
                .hover(|e| e.bg(rgb(LINE)))
                .when(active, |e| e.bg(rgb(TINT)))
                .child(
                    col()
                        .gap(px(3.))
                        .w_full()
                        .child(strong(r.title.clone(), 13., TEXT))
                        .child(text(
                            r.header
                                .device
                                .model
                                .clone()
                                .unwrap_or_else(|| "Unknown device".into()),
                            12.,
                            SUB,
                        ))
                        .child(
                            row()
                                .gap(px(6.))
                                .child(mono(clock(r.started_at as f64), 11., SUB))
                                .child(spacer())
                                .child(if r.active {
                                    strong("Live", 11., TEAL)
                                } else {
                                    text(format_ms(r.duration_ms), 11., SUB)
                                }),
                        )
                        .child(text(bytes(r.size_bytes), 11., QUIET)),
                ),
            );
        }
        if count == 0 {
            list = list.child(text("No matches", 12., SUB).p(px(12.)));
        }
        let mut pane = col().flex_1().h_full();
        if let Some(report) = &self.report {
            pane = pane.child(
                col()
                    .gap(px(6.))
                    .p(px(18.))
                    .flex_shrink_0()
                    .child(strong(report.header.app.package_name.clone(), 15., TEXT))
                    .child(text(
                        format!(
                            "{} screen visits · times marked ~ are estimates",
                            report.visits.len()
                        ),
                        12.,
                        SUB,
                    )),
            );
            if report.visits.is_empty() {
                pane=pane.child(empty("chart-no-axes-gantt","No saved visits","Visits need the debug SDK. Visits still in progress may appear after the session ends."));
            } else {
                pane = pane
                    .child(
                        row()
                            .h(px(34.))
                            .flex_shrink_0()
                            .bg(rgb(SOFT))
                            .px(px(16.))
                            .gap(px(8.))
                            .child(text("Screen", 11., SUB).flex_1())
                            .child(text("Ready", 11., SUB).w(px(78.)))
                            .child(text("Late / total", 11., SUB).w(px(86.)))
                            .child(text("Blocked", 11., SUB).w(px(78.))),
                    )
                    .child(
                        uniform_list(
                            "recorded-visits",
                            report.visits.len(),
                            cx.processor(|s, range: std::ops::Range<usize>, _, _| {
                                range
                                    .filter_map(|i| {
                                        let v = s.report.as_ref()?.visits.get(i)?;
                                        let approx = if v.time_to_ready_ms.is_some()
                                            && v.time_to_ready_confidence.as_deref()
                                                != Some("measured")
                                        {
                                            "~"
                                        } else {
                                            ""
                                        };
                                        Some(
                                            row()
                                                .w_full()
                                                .h(px(36.))
                                                .px(px(16.))
                                                .gap(px(8.))
                                                .border_b_1()
                                                .border_color(rgb(FAINT))
                                                .child(
                                                    strong(
                                                        format!("#{}  {}", v.visit_id, v.label),
                                                        12.,
                                                        TEXT,
                                                    )
                                                    .flex_1(),
                                                )
                                                .child(
                                                    mono(
                                                        format!(
                                                            "{approx}{}",
                                                            format_ms(v.time_to_ready_ms)
                                                        ),
                                                        11.,
                                                        SUB,
                                                    )
                                                    .w(px(78.)),
                                                )
                                                .child(
                                                    mono(
                                                        format!(
                                                            "{} / {}",
                                                            v.frames.late, v.frames.total
                                                        ),
                                                        11.,
                                                        if v.frames.late > 0 {
                                                            ORANGE
                                                        } else {
                                                            SUB
                                                        },
                                                    )
                                                    .w(px(86.)),
                                                )
                                                .child(
                                                    mono(
                                                        format_ms(Some(v.stalls.blocked_ms)),
                                                        11.,
                                                        SUB,
                                                    )
                                                    .w(px(78.)),
                                                ),
                                        )
                                    })
                                    .collect()
                            }),
                        )
                        .flex_1()
                        .min_h_0(),
                    );
            }
        } else {
            pane = pane.child(empty(
                "folders",
                if self.reading_file {
                    "Opening recording…"
                } else {
                    "Choose a recording"
                },
                "Review screen readiness, late frames and time blocked on the main thread.",
            ));
        }
        body = body.child(row().flex_1().min_h_0().child(list).child(pane));
        body
    }
}
