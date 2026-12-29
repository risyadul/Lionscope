//! A still image from the exact hierarchy snapshot, separate from the live device socket.
use crate::{
    Page, Workspace,
    transport::{Picture, decode_png},
    ui::*,
};
use gpui::{prelude::*, *};
use image::Frame;
use lionscope_core::live::Command;
use std::{cell::Cell, rc::Rc, sync::Arc};

#[derive(Default)]
pub struct Preview {
    snapshot: Option<String>,
    pub picture: Option<Picture>,
    error: Option<String>,
    pub bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    pub scroll: UniformListScrollHandle,
}

impl Workspace {
    pub fn update_preview(&mut self, cx: &mut Cx) {
        let requested = self
            .live
            .inspection
            .as_ref()
            .filter(|_| self.connected() && self.page == Page::Inspector)
            .map(|snapshot| snapshot.id.as_str());
        if requested == self.preview.snapshot.as_deref() {
            return;
        }
        if let Some(old) = self.preview.picture.take() {
            cx.drop_image(old.image, None);
        }
        self.preview = Preview::default();
        let Some(id) = requested.map(str::to_owned) else {
            return;
        };
        self.preview.snapshot = Some(id.clone());
        let host = self.host;
        let key = id.clone();
        let task = cx.background_executor().spawn(async move {
            let pixels = decode_png(&host.inspector_png(&key)?)?;
            let (width, height) = pixels.dimensions();
            Ok::<_, std::io::Error>(Picture {
                image: Arc::new(RenderImage::new([Frame::new(pixels)])),
                width,
                height,
                codec: "PNG",
            })
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |s, cx| {
                if s.page != Page::Inspector
                    || s.preview.snapshot.as_ref() != Some(&id)
                    || !s.live.inspection.as_ref().is_some_and(|snap| snap.id == id)
                {
                    return;
                }
                match result {
                    Ok(picture) => s.preview.picture = Some(picture),
                    Err(e) => s.preview.error = Some(e.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn pick_view(&mut self, snapshot: &str, node: Option<u32>) {
        if !self
            .live
            .inspection
            .as_ref()
            .is_some_and(|tree| tree.id == snapshot)
        {
            return;
        }
        self.selected_node = node;
        if self.connected() {
            self.send(Command::SelectInspectorNode {
                snapshot_id: snapshot.to_owned(),
                node_id: node,
            });
        }
    }

    pub fn inspector_panel(&self, width: f32, window: &Window, cx: &mut Cx) -> Div {
        let tree = self.inspector(cx);
        if self.example() {
            return tree;
        }
        let Some(snapshot) = &self.live.inspection else {
            return tree;
        };
        // Never combine a previous snapshot's pixels with a new tree, even for one render.
        if self.preview.snapshot.as_ref() != Some(&snapshot.id) {
            return tree;
        }
        let Some(display) = snapshot
            .display
            .as_ref()
            .filter(|d| d.width > 0 && d.height > 0)
        else {
            return tree;
        };
        let (dw, dh) = (display.width as f32, display.height as f32);
        let side = (width * 0.31).clamp(184., 364.);
        let mut viewer = col()
            .h_full()
            .w(px(side))
            .flex_shrink_0()
            .border_r_1()
            .border_color(rgb(LINE))
            .bg(rgb(SOFT))
            .child(
                row()
                    .h(px(34.))
                    .px(px(14.))
                    .flex_shrink_0()
                    .gap(px(7.))
                    .child(icon("scan-line", 14., SUB))
                    .child(strong("Snapshot", 12., TEXT))
                    .child(spacer())
                    .child(mono(
                        format!("{} × {}", display.width, display.height),
                        10.,
                        QUIET,
                    )),
            );
        if let Some(pic) = &self.preview.picture {
            let height = f32::from(window.viewport_size().height);
            let scale = ((side - 28.) / pic.width as f32)
                .min(((height - 268.) / pic.height as f32).max(0.01));
            let bounds = self.preview.bounds.clone();
            let snap = snapshot.id.clone();
            let highlight = snapshot
                .nodes
                .iter()
                .find(|node| self.selected_node == Some(node.id))
                .and_then(|node| node.visible_bounds);
            let image = div()
                .relative()
                .id("inspector-screen")
                .cursor_crosshair()
                .shadow_sm()
                .w(px(pic.width as f32 * scale))
                .h(px(pic.height as f32 * scale))
                .flex_shrink_0()
                .child(
                    img(pic.image.clone())
                        .size_full()
                        .object_fit(ObjectFit::Contain),
                )
                .child(
                    canvas(
                        move |b, _, _| bounds.set(Some(b)),
                        move |bounds, _, window, _| {
                            if let Some([x1, y1, x2, y2]) = highlight {
                                let loc = |x: i32, y: i32| {
                                    point(
                                        bounds.origin.x
                                            + bounds.size.width * (x as f32 / dw).clamp(0., 1.),
                                        bounds.origin.y
                                            + bounds.size.height * (y as f32 / dh).clamp(0., 1.),
                                    )
                                };
                                let (a, b) = (loc(x1, y1), loc(x2, y2));
                                if b.x > a.x && b.y > a.y {
                                    window.paint_quad(quad(
                                        Bounds::new(a, size(b.x - a.x, b.y - a.y)),
                                        px(1.),
                                        rgb(BLUE).alpha(0.15),
                                        px(2.),
                                        rgb(BLUE),
                                        BorderStyle::Solid,
                                    ));
                                }
                            }
                        },
                    )
                    .absolute()
                    .inset_0(),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |s, e: &MouseDownEvent, _, cx| {
                        let Some(b) = s.preview.bounds.get() else {
                            return;
                        };
                        if b.size.width <= px(0.) || b.size.height <= px(0.) {
                            return;
                        }
                        let Some(tree) = s.live.inspection.as_ref().filter(|tree| tree.id == snap)
                        else {
                            return;
                        };
                        let x = ((e.position.x - b.origin.x) / b.size.width * dw).floor() as i32;
                        let y = ((e.position.y - b.origin.y) / b.size.height * dh).floor() as i32;
                        let hit = tree.pick(x, y);
                        if let Some(i) = tree.nodes.iter().position(|n| Some(n.id) == hit) {
                            s.filter.clear();
                            s.typing = false;
                            s.preview.scroll.scroll_to_item(i, ScrollStrategy::Center);
                        }
                        s.pick_view(&snap, hit);
                        cx.notify();
                    }),
                );
            viewer = viewer
                .child(col().flex_1().items_center().justify_center().child(image))
                .child(
                    text("Select a view on the image", 11., SUB)
                        .text_center()
                        .mb(px(14.)),
                );
        } else if let Some(err) = &self.preview.error {
            viewer = viewer.child(empty("scan-line", "Preview unavailable", err.clone()));
        } else {
            viewer = viewer.child(empty("scan-line", "Loading snapshot…", ""));
        }
        row()
            .flex_1()
            .min_h_0()
            .child(viewer)
            .child(col().h_full().flex_1().child(tree))
    }
}
