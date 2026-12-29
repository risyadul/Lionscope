use crate::{Workspace, ui::*};
use gpui::{prelude::*, *};
use lionscope_core::client::{Input, Nav};
use std::time::{Duration, Instant};

fn coordinates(bounds: Bounds<Pixels>, pos: Point<Pixels>) -> Option<(f32, f32)> {
    if bounds.size.width <= px(0.) || bounds.size.height <= px(0.) {
        return None;
    }
    Some((
        ((pos.x - bounds.origin.x) / bounds.size.width).clamp(0., 1.),
        ((pos.y - bounds.origin.y) / bounds.size.height).clamp(0., 1.),
    ))
}

impl Workspace {
    fn release_touch(&mut self, e: &MouseUpEvent, _: &mut Window, _: &mut Cx) {
        if self.dragging {
            self.dragging = false;
            if let Some((x, y)) = self
                .screen_bounds
                .get()
                .and_then(|b| coordinates(b, e.position))
            {
                self.input(Input::Touch { x, y, down: false });
            }
        }
    }

    pub fn device(&self, width: f32, window: &Window, cx: &mut Cx) -> Div {
        let mirror = self.mirror.as_ref().expect("visible device");
        let mut panel = col()
            .h_full()
            .flex_shrink_0()
            .w(px(width))
            .bg(rgb(SOFT))
            .border_l_1()
            .border_color(rgb(LINE))
            .px(px(14.))
            .child(
                row()
                    .h(px(52.))
                    .gap(px(8.))
                    .child(icon("smartphone", 16., SUB))
                    .child(strong("Device", 14., TEXT))
                    .child(spacer())
                    .child(tool(
                        "screen-reload",
                        "Reconnect mirror",
                        "refresh-cw",
                        cx,
                        |s, w, cx| {
                            s.close_mirror(Some(w), cx);
                            s.toggle_mirror(w, cx);
                        },
                    ))
                    .child(tool(
                        "screen-close",
                        "Close device mirror",
                        "x",
                        cx,
                        |s, w, cx| s.close_mirror(Some(w), cx),
                    )),
            );
        if let Some(error) = &mirror.error {
            panel = panel
                .child(empty("smartphone", "Mirror unavailable", error.clone()))
                .child(
                    action(
                        "png-retry",
                        if self.png {
                            "Try automatic codec"
                        } else {
                            "Try PNG on emulator"
                        },
                        "refresh-cw",
                        cx,
                        |s, w, cx| {
                            s.png = !s.png;
                            s.close_mirror(Some(w), cx);
                            s.toggle_mirror(w, cx);
                        },
                    )
                    .mb(px(24.)),
                );
        } else if let Some(pic) = &mirror.image {
            let scale = ((width - 42.) / pic.width as f32)
                .min((f32::from(window.viewport_size().height) - 262.) / pic.height as f32)
                .max(0.01);
            let (w, h) = (px(pic.width as f32 * scale), px(pic.height as f32 * scale));
            let bounds = self.screen_bounds.clone();
            let display = div()
                .id("mirror-frame")
                .w(w)
                .h(h)
                .relative()
                .overflow_hidden()
                .cursor_pointer()
                .child(
                    img(pic.image.clone())
                        .size_full()
                        .object_fit(ObjectFit::Contain),
                )
                .child(
                    canvas(move |b, _, _| bounds.set(Some(b)), |_, _, _, _| {})
                        .absolute()
                        .inset_0(),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|s, event: &MouseDownEvent, _, _| {
                        if let Some((x, y)) = s
                            .screen_bounds
                            .get()
                            .and_then(|b| coordinates(b, event.position))
                        {
                            s.dragging = true;
                            s.last_move = None;
                            s.input(Input::Touch { x, y, down: true });
                        }
                    }),
                )
                .on_mouse_move(cx.listener(|s, e: &MouseMoveEvent, _, _| {
                    if s.dragging
                        && e.pressed_button == Some(MouseButton::Left)
                        && s.last_move
                            .is_none_or(|last| last.elapsed() >= Duration::from_millis(12))
                        && let Some((x, y)) = s
                            .screen_bounds
                            .get()
                            .and_then(|b| coordinates(b, e.position))
                    {
                        s.last_move = Some(Instant::now());
                        s.input(Input::Touch { x, y, down: true });
                    }
                }))
                .on_mouse_up(MouseButton::Left, cx.listener(Self::release_touch))
                .on_mouse_up_out(MouseButton::Left, cx.listener(Self::release_touch));
            let mut controls = row().justify_center().gap(px(18.)).mt(px(13.));
            for (id, name, glyph, button) in [
                ("back", "Back", "chevron-left", Nav::Back),
                ("home", "Home", "circle", Nav::Home),
                ("recents", "Recent apps", "square", Nav::Recents),
            ] {
                controls = controls.child(
                    tool(id, name, glyph, cx, move |s, _, _| {
                        s.input(Input::Button(button))
                    })
                    .size(px(32.)),
                );
            }
            panel = panel
                .child(
                    col()
                        .flex_1()
                        .justify_center()
                        .items_center()
                        .child(
                            div()
                                .p(px(5.))
                                .bg(rgb(INK))
                                .rounded(px(10.))
                                .shadow_md()
                                .child(display),
                        )
                        .child(controls),
                )
                .child(rule())
                .child(
                    row()
                        .h(px(40.))
                        .child(text(format!("{} × {}", pic.width, pic.height), 11., SUB))
                        .child(spacer())
                        .child(mono(pic.codec, 11., QUIET)),
                );
        } else {
            panel = panel.child(empty(
                "smartphone",
                "Connecting…",
                "Waiting for the first frame.",
            ));
        }
        panel
    }
}

#[cfg(test)]
mod tests {
    use super::coordinates;
    use gpui::{Bounds, point, px, size};
    #[test]
    fn scales_touch_to_frame_and_clamps_drag_release() {
        let bounds = Bounds::new(point(px(400.), px(30.)), size(px(200.), px(300.)));
        assert_eq!(
            coordinates(bounds, point(px(500.), px(105.))),
            Some((0.5, 0.25))
        );
        assert_eq!(
            coordinates(bounds, point(px(24.), px(350.))),
            Some((0., 1.))
        );
    }
}
