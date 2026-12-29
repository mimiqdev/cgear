//! The view of an icon in any style, and the clock of its motion.

use std::rc::Rc;

use nsh_core::element::{Memo, Prop, SharedString};
use nsh_core::prelude::*;
use nsh_core::time;

use crate::draw::{self, Layer};

/// The square an icon is drawn on, in its own units.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Grid {
    /// The top left corner of the square that takes up the icon's size.
    pub(crate) origin: [f64; 2],
    pub(crate) side: f64,
    /// How far past the square a motion or a shadow reaches.
    pub(crate) margin: f64,
}

/// What an icon of any style is given.
pub(crate) struct Shown {
    pub(crate) grid: Grid,
    pub(crate) size: Prop<f32>,
    pub(crate) hover: Prop<Option<bool>>,
    pub(crate) label: Prop<Option<SharedString>>,
}

/// The player of an icon in one style. Times are milliseconds.
pub(crate) trait Player: 'static {
    /// Takes over what the component is given now. It moves there, unless
    /// `still` asks for no motion.
    fn update(&self, hovered: bool, now: f64, still: bool);
    /// The frame at `now` as SVG, and whether another one follows it. It
    /// follows the props that change how the icon looks.
    fn frame(&self, now: f64) -> (String, bool);
}

/// The view that shows what `player` plays.
pub(crate) fn show(shown: Shown, player: impl Player) -> View {
    let Shown {
        grid,
        size,
        hover,
        label,
    } = shown;
    let player = Rc::new(player);
    let start = time::now();
    let since = move |at: time::Instant| at.saturating_duration_since(start).as_secs_f64() * 1000.0;
    let over = signal(false);
    // The time of the frame on screen.
    let now = signal(0.0_f64);

    let frames = player.clone();
    let frame = computed(move || frames.frame(now.get()));
    let changed = player;
    effect(move || {
        let hovered = hover.get().unwrap_or_else(|| over.get());
        // A display frame may have begun a little before what it brings.
        let at = since(time::now()).max(untracked(|| now.get()));
        changed.update(hovered, at, reduce_motion());
        now.set(at);
    });
    // Asks for a frame after each one that is not the last. NSH cancels it when
    // this runs again before it comes, as when the hover ends between two
    // frames, so each run asks anew and there is never more than one.
    effect(move || {
        now.get();
        if frame.with(|(_, moving)| *moving) {
            request_animation_frame(move |at| {
                now.set(since(at).max(now.get_untracked()));
            });
        }
    });

    let layers = computed(move || {
        let scale = f64::from(size.get()) / grid.side;
        let origin = grid.origin.map(|v| v - grid.margin);
        frame.with(|(svg, _)| draw::layers(svg, scale, origin).unwrap_or_default())
    });
    // How many canvases each layer has.
    let counts = computed(move || {
        layers.with(|layers| {
            let counts = layers.iter().map(|layer| layer.drawings.len());
            counts.collect::<Vec<_>>()
        })
    });
    view()
        .size(move || px(size.get()))
        .flex_shrink_0()
        .on_mouse_enter(move |_: &MouseEvent| over.set(true))
        .on_mouse_leave(move |_: &MouseEvent| over.set(false))
        .accessible(move || label.get().is_some())
        .accessibility_elements_hidden(move || label.get().is_none())
        .role(AccessibilityRole::Image)
        .label(move || label.get().unwrap_or_default())
        .child(dynamic(move || {
            let layer = |(index, count)| layer(layers, index, count, size, grid);
            counts
                .get()
                .into_iter()
                .enumerate()
                .map(layer)
                .collect::<Vec<_>>()
        }))
}

/// One of the layers of an icon.
fn layer(
    layers: Memo<Vec<Layer>>,
    index: usize,
    count: usize,
    size: Prop<f32>,
    grid: Grid,
) -> View {
    let units = move |units: f64| px((f64::from(size.get()) * units / grid.side) as f32);
    let side = move || units(grid.side + 2.0 * grid.margin);
    let sheet = move |sheet: usize| {
        canvas(move || {
            layers.with(|layers| {
                let layer = layers.get(index);
                let drawing = layer.and_then(|layer| layer.drawings.get(sheet));
                Painter::from(
                    drawing
                        .map(|drawing| (**drawing).clone())
                        .unwrap_or_default(),
                )
            })
        })
        .absolute()
        .left(px(0.0))
        .top(px(0.0))
        .size(side)
    };
    view()
        .absolute()
        .left(move || units(-grid.margin))
        .top(move || units(-grid.margin))
        .size(side)
        .opacity(move || layers.with(|layers| layers.get(index).map_or(1.0, |layer| layer.opacity)))
        .children((0..count).map(sheet))
}
