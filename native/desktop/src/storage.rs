use crate::{
    Page, Workspace,
    panels::{detail, wrapped},
    ui::*,
};
use gpui::{prelude::*, *};
use lionscope_core::storage::{Grid, Read};

impl Workspace {
    pub fn read_storage(&mut self, read: Read) {
        if self.page != Page::Storage || !self.connected() || !self.live.can_read_storage() {
            return;
        }
        if let Some(command) = self.live.storage.begin(read)
            && !self.send(command)
        {
            self.live.storage.fail("Cannot read storage now.");
        }
    }

    pub fn storage(&self, width: f32, cx: &mut Cx) -> Div {
        let storage = &self.live.storage;
        let mut panel = col()
            .flex_1()
            .child(
                row()
                    .h(px(68.))
                    .px(px(22.))
                    .gap(px(12.))
                    .flex_shrink_0()
                    .child(self.heading("Storage"))
                    .child(text("Read only", 12., SUB))
                    .child(spacer())
                    .when(self.live.can_read_storage() && !storage.waiting(), |e| {
                        e.child(action(
                            "sources",
                            if storage.catalog.is_none() {
                                "List sources"
                            } else {
                                "Reload sources"
                            },
                            "refresh-cw",
                            cx,
                            |s, _, _| s.read_storage(Read::List),
                        ))
                    })
                    .when(storage.waiting(), |e| e.child(text("Reading…", 12., SUB))),
            )
            .child(rule());
        if !self.live.storage_read {
            return panel.child(empty(
                "database",
                "Storage read is off",
                "Check the shared server’s permissions in the web dashboard or CLI.",
            ));
        }
        if !self.live.can_read_storage() {
            return panel.child(empty("database","Waiting for the SDK","Start profiling a debug app with an authenticated SDK connection to read its preferences and registered databases."));
        }
        if let Some(error) = &storage.error {
            return panel.child(empty("database", "Could not read storage", error.clone()));
        }
        let Some(catalog) = &storage.catalog else {
            return panel.child(empty("database",if storage.waiting(){"Loading sources…"}else{"Browse app storage"},"List SharedPreferences files and registered Room databases. Values can include credentials. Data is cleared when you leave Storage."));
        };
        let left = if width < 740. { 172. } else { 224. };
        let mut list = col()
            .id("sources-list")
            .h_full()
            .w(px(left))
            .flex_shrink_0()
            .border_r_1()
            .border_color(rgb(LINE))
            .bg(rgb(SOFT))
            .p(px(10.))
            .overflow_y_scroll()
            .gap(px(3.))
            .child(strong("Preferences", 12., SUB).flex_shrink_0().p(px(6.)));
        if catalog.prefs.is_empty() {
            list = list.child(text("No files", 12., QUIET).flex_shrink_0().px(px(6.)));
        }
        for (i, file) in catalog.prefs.iter().enumerate() {
            let name = file.name.clone();
            let active = storage
                .grid
                .as_ref()
                .is_some_and(|g| g.table.is_none() && g.name == name);
            list = list.child(
                target(("prefs", i), name.clone(), cx, move |s, _, _| {
                    s.read_storage(Read::Prefs(name.clone()))
                })
                .w_full()
                .h(px(30.))
                .flex_shrink_0()
                .px(px(8.))
                .gap(px(8.))
                .rounded(px(6.))
                .hover(|e| e.bg(rgb(LINE)))
                .when(active, |e| e.bg(rgb(TINT)))
                .child(icon("layers", 14., SUB))
                .child(text(file.name.clone(), 12., TEXT)),
            );
        }
        if catalog.prefs_truncated {
            list = list.child(text("Partial file list", 11., ORANGE).flex_shrink_0());
        }
        list = list.child(
            strong("Databases", 12., SUB)
                .flex_shrink_0()
                .mt(px(12.))
                .p(px(6.)),
        );
        if catalog.databases.is_empty() {
            list = list.child(
                text("None registered", 12., QUIET)
                    .flex_shrink_0()
                    .px(px(6.)),
            );
        }
        for (i, db) in catalog.databases.iter().enumerate() {
            let name = db.name.clone();
            if db.status != "ok" {
                list = list.child(
                    col()
                        .p(px(7.))
                        .flex_shrink_0()
                        .child(text(name, 12., SUB))
                        .child(text(db.status.clone(), 11., QUIET)),
                );
                continue;
            }
            let schema = storage.schema.as_ref().filter(|v| v.name == name);
            list = list.child(
                target(("database", i), name.clone(), cx, move |s, _, _| {
                    s.read_storage(Read::Schema(name.clone()))
                })
                .w_full()
                .h(px(31.))
                .flex_shrink_0()
                .gap(px(8.))
                .px(px(8.))
                .rounded(px(6.))
                .hover(|e| e.bg(rgb(LINE)))
                .when(schema.is_some(), |e| e.bg(rgb(TINT)))
                .child(icon("database", 14., BLUE))
                .child(strong(db.name.clone(), 12., TEXT)),
            );
            if let Some(schema) = schema {
                for (j, table) in schema.tables.iter().enumerate() {
                    let name = table.name.clone();
                    let active =
                        storage.grid.as_ref().and_then(|g| g.table.as_ref()) == Some(&name);
                    list = list.child(
                        target(("table", j), name.clone(), cx, move |s, _, _| {
                            s.read_storage(Read::Table(name.clone()))
                        })
                        .w_full()
                        .pl(px(29.))
                        .h(px(25.))
                        .flex_shrink_0()
                        .gap(px(6.))
                        .rounded(px(5.))
                        .hover(|e| e.bg(rgb(LINE)))
                        .when(active, |e| e.bg(rgb(TINT)))
                        .child(text(
                            table.name.clone(),
                            12.,
                            if active { BLUE } else { SUB },
                        )),
                    );
                }
            }
        }
        if catalog.untracked > 0 {
            list = list.child(text(
                format!("{} untracked", catalog.untracked),
                11.,
                ORANGE,
            ));
        }
        let mut pane = col().flex_1().h_full();
        if storage.waiting() {
            pane = pane.child(empty(
                "database",
                "Reading…",
                "Waiting for the app to respond.",
            ));
        } else if let Some(grid) = &storage.grid {
            pane = pane.child(self.grid(grid, width - left, cx));
        } else if let Some(schema) = &storage.schema {
            pane = pane.child(
                row()
                    .h(px(47.))
                    .flex_shrink_0()
                    .px(px(16.))
                    .gap(px(8.))
                    .child(strong(schema.name.clone(), 14., TEXT))
                    .child(text(
                        format!("{} tables and views", schema.tables.len()),
                        12.,
                        SUB,
                    ))
                    .when(schema.tables_truncated, |e| {
                        e.child(text("Partial schema", 11., ORANGE))
                    }),
            );
            let mut tables = col().flex_1().id("schema").overflow_y_scroll();
            for (i, table) in schema.tables.iter().enumerate() {
                let columns = table
                    .columns
                    .iter()
                    .map(|c| {
                        format!(
                            "{} {}{}",
                            c.name,
                            c.declared,
                            if c.pk > 0 { " (PK)" } else { "" }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("   ·   ");
                let name = table.name.clone();
                tables = tables.child(
                    target(("schema-row", i), name.clone(), cx, move |s, _, _| {
                        s.read_storage(Read::Table(name.clone()))
                    })
                    .h(px(54.))
                    .w_full()
                    .flex_shrink_0()
                    .px(px(17.))
                    .gap(px(12.))
                    .border_t_1()
                    .border_color(rgb(FAINT))
                    .hover(|e| e.bg(rgb(SOFT)))
                    .child(
                        col()
                            .flex_1()
                            .child(strong(table.name.clone(), 13., TEXT))
                            .child(mono(columns, 11., SUB)),
                    )
                    .child(text(table.kind.clone(), 11., SUB))
                    .child(icon("chevron-right", 14., QUIET)),
                );
            }
            pane = pane.child(tables);
        } else {
            pane=pane.child(empty("database","Select a source","Opening a preferences file loads it into the app. Reading a Room table briefly holds a transaction."));
        }
        panel = panel.child(row().flex_1().min_h_0().child(list).child(pane));
        panel.child(
            row()
                .h(px(32.))
                .flex_shrink_0()
                .px(px(20.))
                .bg(rgb(SOFT))
                .border_t_1()
                .border_color(rgb(LINE))
                .child(text(
                    "Original values may include credentials. Leave Storage to clear this view.",
                    11.,
                    SUB,
                )),
        )
    }

    fn grid(&self, grid: &Grid, width: f32, cx: &mut Cx) -> Div {
        let cols = grid.columns.len();
        let step = (((width - 26.) / 140.) as usize).max(2);
        let start = self.live.storage.first_column.min(cols.saturating_sub(1));
        let end = (start + step).min(cols);
        let mut head = row()
            .h(px(48.))
            .px(px(14.))
            .gap(px(8.))
            .flex_shrink_0()
            .child(strong(
                grid.table.clone().unwrap_or_else(|| grid.name.clone()),
                14.,
                TEXT,
            ))
            .child(text(format!("{} rows", grid.rows.len()), 11., SUB))
            .when(grid.truncated, |e| e.child(text("Partial", 11., ORANGE)))
            .child(spacer());
        if start > 0 || end < cols {
            head = head
                .child(tool(
                    "prev-columns",
                    "Previous columns",
                    "chevron-left",
                    cx,
                    move |s, _, _| s.live.storage.first_column = start.saturating_sub(step),
                ))
                .child(mono(format!("{}–{end}/{cols}", start + 1), 11., SUB))
                .child(tool(
                    "next-columns",
                    "Next columns",
                    "chevron-right",
                    cx,
                    move |s, _, _| {
                        if end < cols {
                            s.live.storage.first_column = end;
                        }
                    },
                ));
        }
        let first = grid
            .table
            .clone()
            .map(Read::Table)
            .unwrap_or_else(|| Read::Prefs(grid.name.clone()));
        head = head
            .child(tool(
                "first-page",
                "Reload first page",
                "refresh-cw",
                cx,
                move |s, _, _| s.read_storage(first.clone()),
            ))
            .when(grid.next.is_some(), |e| {
                e.child(action(
                    "next-page",
                    "Next",
                    "chevron-right",
                    cx,
                    |s, _, _| s.read_storage(Read::Next),
                ))
            });
        let mut titles = row()
            .bg(rgb(SOFT))
            .h(px(32.))
            .px(px(10.))
            .gap(px(4.))
            .flex_shrink_0();
        for label in &grid.columns[start..end] {
            titles = titles.child(strong(label.clone(), 12., SUB).px(px(6.)).flex_1());
        }
        let mut body = col().flex_1().child(head).child(titles);
        if grid.rows.is_empty() {
            return body.child(empty(
                "database",
                "No rows",
                "The selected source returned an empty page.",
            ));
        }
        body = body.child(
            uniform_list(
                "cells",
                grid.rows.len(),
                cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                    let Some(grid) = &s.live.storage.grid else {
                        return vec![];
                    };
                    range
                        .filter_map(|i| {
                            let record = grid.rows.get(i)?;
                            let mut line = row()
                                .w_full()
                                .h(px(33.))
                                .px(px(10.))
                                .gap(px(4.))
                                .border_b_1()
                                .border_color(rgb(FAINT));
                            for (j, label) in grid.columns.iter().enumerate().take(end).skip(start)
                            {
                                let cell = record.get(j)?;
                                let selected = s.live.storage.selected == Some((i, j));
                                line = line.child(
                                    target(
                                        ("cell", i * 256 + j),
                                        format!("Row {}, {label}", i + 1),
                                        cx,
                                        move |s, _, _| s.live.storage.selected = Some((i, j)),
                                    )
                                    .flex_1()
                                    .h_full()
                                    .px(px(6.))
                                    .hover(|e| e.bg(rgb(SIDE)))
                                    .when(selected, |e| e.bg(rgb(TINT)))
                                    .child(mono(
                                        cell.display(),
                                        12.,
                                        if cell.t == "redacted" { ORANGE } else { TEXT },
                                    )),
                                );
                            }
                            Some(line)
                        })
                        .collect()
                }),
            )
            .flex_1()
            .min_h_0(),
        );
        if let Some((i, j)) = self.live.storage.selected
            && let Some(cell) = grid.rows.get(i).and_then(|r| r.get(j))
        {
            let bits = cell
                .bits
                .as_ref()
                .map(|v| format!("  ·  {v}"))
                .unwrap_or_default();
            body = body.child(
                detail(
                    format!("{}  ·  {}{bits}", grid.columns[j], cell.t),
                    |s| s.live.storage.selected = None,
                    cx,
                )
                .child(
                    col()
                        .id("value")
                        .max_h(px(132.))
                        .overflow_y_scroll()
                        .child(wrapped(cell.display())),
                ),
            );
        }
        body
    }
}
