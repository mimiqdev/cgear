//! The component of each style.

use std::cell::RefCell;

use kubai_icons::{Paint, duotone, layered, line};
use nsh_core::prelude::*;

use crate::draw::CURRENT;
use crate::motion::{self, Grid, Player, Shown};
use crate::source::{DuotoneSource, LayeredSource, LineSource};

/// How a line icon is drawn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum LineVariant {
    /// Lines in one colour.
    #[default]
    Outline,
    /// The inner and key parts in a light tone, under the dark lines.
    #[prop(rename = "line-duo")]
    LineDuo,
    /// Closed shapes filled, with their details knocked out.
    Fill,
    /// Dark lines over areas filled in a light tone.
    #[prop(rename = "solid-tint")]
    SolidTint,
}

impl From<LineVariant> for line::Variant {
    fn from(variant: LineVariant) -> Self {
        match variant {
            LineVariant::Outline => line::Variant::Outline,
            LineVariant::LineDuo => line::Variant::LineDuo,
            LineVariant::Fill => line::Variant::Fill,
            LineVariant::SolidTint => line::Variant::SolidTint,
        }
    }
}

/// How the layers of a layered icon are coloured.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum LayeredVariant {
    /// Strong fills with white marks.
    #[default]
    Color,
    /// Fills lifted toward white, outlines a step deeper and dark marks.
    Soft,
}

fn rgb_of(color: Hsla) -> [u8; 3] {
    let packed: u32 = Rgba::from(color).into();
    let [r, g, b, _] = packed.to_be_bytes();
    [r, g, b]
}

fn hex(color: Hsla) -> String {
    let [r, g, b] = rgb_of(color);
    format!("#{r:02X}{g:02X}{b:02X}")
}

/// The colour a component is given, and how opaque it makes the icon.
fn opacity(color: Option<Hsla>) -> f32 {
    color.map_or(1.0, |color| color.a)
}

/// The props of [`LineIcon`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct LineIconProps {
    /// The icon: a constant of `kubai-icons-nsh/line`.
    ///
    /// # Rust
    ///
    /// One of the functions of [`line`]: `.icon(line::trash())`.
    pub icon: Prop<LineSource>,
    /// Its width and height in points.
    #[prop(default = 24.0)]
    pub size: Prop<f32>,
    /// The width of its lines, of the 24 units the icon is wide.
    #[prop(default = 2.0)]
    pub stroke_width: Prop<f32>,
    /// How it is drawn.
    #[prop(default)]
    pub variant: Prop<LineVariant>,
    /// Its colour; left out, the text colour around it.
    pub color: Prop<Option<Hsla>>,
    /// The light parts of `line-duo`; left out, a light tone of the colour.
    pub light_color: Prop<Option<Hsla>>,
    /// The filled areas of `solid-tint`; left out, a light tone of the colour.
    pub fill_color: Prop<Option<Hsla>>,
    /// Its corner badge; left out, the colour of the icon.
    pub badge_color: Prop<Option<Hsla>>,
    /// Gives a corner badge the colour of what it means: green for a plus, red
    /// for a minus.
    #[prop(default)]
    pub semantic_badge: Prop<bool>,
    /// Plays the motion while it is `true`, for a button around the icon that
    /// is hovered; left out, the motion follows the mouse over the icon.
    /// `false` keeps the icon still.
    pub hover: Prop<Option<bool>>,
    /// What screen readers say for an icon that stands alone; left out, the
    /// icon is decorative and hidden from them.
    pub label: Prop<Option<SharedString>>,
}

struct LinePlayer {
    props: LineIconProps,
    player: RefCell<line::Player>,
}

impl LinePlayer {
    fn paint(&self, icon: &line::Icon) -> Paint {
        let props = &self.props;
        let mut paint = match props.color.get() {
            Some(color) => line::paint(rgb_of(color)),
            None => Paint {
                light: format!("{CURRENT}@0.42"),
                fill: format!("{CURRENT}@0.2"),
                ..Paint::solid(CURRENT)
            },
        };
        if let Some(light) = props.light_color.get() {
            paint.light = hex(light);
        }
        if let Some(fill) = props.fill_color.get() {
            paint.fill = hex(fill);
        }
        if let Some(badge) = props.badge_color.get() {
            paint.badge = hex(badge);
        } else if let Some(tone) = icon.tone().filter(|_| props.semantic_badge.get()) {
            paint.badge = tone.to_string();
        }
        paint
    }
}

impl Player for LinePlayer {
    fn update(&self, hovered: bool, now: f64, still: bool) {
        let props = &self.props;
        let source = props.icon.get();
        let Some(icon) = source.icon() else {
            return;
        };
        let look =
            untracked(|| icon.look(props.variant.get().into(), props.stroke_width.get().into()));
        let mut player = self.player.borrow_mut();
        player.hover(look, hovered, now);
        if still {
            // It is at rest before its motion and after it.
            player.reset();
        }
    }

    fn frame(&self, now: f64) -> (String, bool) {
        let props = &self.props;
        let source = props.icon.get();
        let Some(icon) = source.icon() else {
            return (String::new(), false);
        };
        let look = icon.look(props.variant.get().into(), props.stroke_width.get().into());
        self.player.borrow().frame(look, now, &self.paint(icon))
    }
}

/// A line icon, which plays its motion once when the mouse comes over it, or
/// over and over while it stays, as the icon's motion goes.
#[component]
pub fn LineIcon(props: LineIconProps) -> impl IntoElement {
    let shown = Shown {
        grid: Grid {
            origin: [0.0, 0.0],
            side: 24.0,
            margin: 6.0,
        },
        size: props.size,
        hover: props.hover,
        label: props.label,
    };
    let color = props.color;
    let player = LinePlayer {
        props,
        player: RefCell::default(),
    };
    motion::show(shown, player).opacity(move || opacity(color.get()))
}

/// The props of [`DuotoneIcon`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct DuotoneIconProps {
    /// The icon: a constant of `kubai-icons-nsh/duotone`.
    ///
    /// # Rust
    ///
    /// One of the functions of [`duotone`]: `.icon(duotone::trash())`.
    pub icon: Prop<DuotoneSource>,
    /// Its width and height in points.
    #[prop(default = 24.0)]
    pub size: Prop<f32>,
    /// The colour of its accents (#5A76F2 when left out).
    pub color: Prop<Option<Hsla>>,
    /// The body of the icon; left out, a light tone of the colour.
    pub light_color: Prop<Option<Hsla>>,
    /// Its corner badge; left out, the colour of the icon.
    pub badge_color: Prop<Option<Hsla>>,
    /// Holds the hovered pose while it is `true`, for a button around the icon
    /// that is hovered; left out, the motion follows the mouse over the icon.
    /// `false` keeps the icon still.
    pub hover: Prop<Option<bool>>,
    /// What screen readers say for an icon that stands alone; left out, the
    /// icon is decorative and hidden from them.
    pub label: Prop<Option<SharedString>>,
}

struct DuotonePlayer {
    props: DuotoneIconProps,
    /// The player, and the icon it is for.
    player: RefCell<Option<(DuotoneSource, duotone::Player)>>,
}

impl Player for DuotonePlayer {
    fn update(&self, hovered: bool, now: f64, still: bool) {
        let source = self.props.icon.get();
        let Some(icon) = source.icon() else {
            return;
        };
        let mut kept = self.player.borrow_mut();
        match &mut *kept {
            Some((of, player)) if *of == source && !still => player.hover(icon, hovered, now),
            _ => {
                let mut player = duotone::Player::default();
                player.jump(hovered);
                *kept = Some((source.clone(), player));
            }
        }
    }

    fn frame(&self, now: f64) -> (String, bool) {
        let props = &self.props;
        let source = props.icon.get();
        let Some(icon) = source.icon() else {
            return (String::new(), false);
        };
        let mut paint = duotone::paint(props.color.get().map_or([0x5A, 0x76, 0xF2], rgb_of));
        if let Some(light) = props.light_color.get() {
            paint.light = hex(light);
        }
        if let Some(badge) = props.badge_color.get() {
            paint.badge = hex(badge);
        }
        match &*self.player.borrow() {
            Some((of, player)) if *of == source => player.frame(icon, now, &paint),
            // The update that comes next brings the player.
            _ => (icon.svg(&paint), false),
        }
    }
}

/// A two-tone icon, which goes to a pose and holds it while the mouse is over
/// it.
#[component]
pub fn DuotoneIcon(props: DuotoneIconProps) -> impl IntoElement {
    let shown = Shown {
        grid: Grid {
            origin: [0.0, 0.0],
            side: 16.0,
            margin: 2.0,
        },
        size: props.size,
        hover: props.hover,
        label: props.label,
    };
    let color = props.color;
    let player = DuotonePlayer {
        props,
        player: RefCell::default(),
    };
    motion::show(shown, player).opacity(move || opacity(color.get()))
}

/// The props of [`LayeredIcon`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct LayeredIconProps {
    /// The icon: a constant of `kubai-icons-nsh/layered`.
    ///
    /// # Rust
    ///
    /// One of the functions of [`layered`]: `.icon(layered::folder())`.
    pub icon: Prop<LayeredSource>,
    /// Its width and height in points. Its shadow reaches a little further.
    #[prop(default = 24.0)]
    pub size: Prop<f32>,
    /// The colour all its layers derive from (#5393FF when left out).
    pub color: Prop<Option<Hsla>>,
    /// How its layers are coloured.
    #[prop(default)]
    pub variant: Prop<LayeredVariant>,
    /// Its corner badge or slash; left out, dark grey.
    pub badge_color: Prop<Option<Hsla>>,
    /// Gives a corner badge the colour of what it means: green for a plus, red
    /// for a minus.
    #[prop(default)]
    pub semantic_badge: Prop<bool>,
    /// Holds the hovered pose while it is `true`, for a button around the icon
    /// that is hovered; left out, the motion follows the mouse over the icon.
    /// `false` keeps the icon still.
    pub hover: Prop<Option<bool>>,
    /// Turns on an icon that has an on state, such as a saved bookmark.
    #[prop(default)]
    pub active: Prop<bool>,
    /// What screen readers say for an icon that stands alone; left out, the
    /// icon is decorative and hidden from them.
    pub label: Prop<Option<SharedString>>,
}

struct LayeredPlayer {
    props: LayeredIconProps,
    /// The player, and the icon it is for.
    player: RefCell<Option<(LayeredSource, layered::Player)>>,
}

impl Player for LayeredPlayer {
    fn update(&self, hovered: bool, now: f64, still: bool) {
        let source = self.props.icon.get();
        let Some(icon) = source.icon() else {
            return;
        };
        let active = self.props.active.get();
        let mut kept = self.player.borrow_mut();
        match &mut *kept {
            Some((of, player)) if *of == source && !still => {
                player.hover(icon, hovered, now);
                player.select(icon, active, now);
            }
            _ => {
                let mut player = layered::Player::default();
                player.select(icon, active, now);
                player.jump(hovered);
                *kept = Some((source.clone(), player));
            }
        }
    }

    fn frame(&self, now: f64) -> (String, bool) {
        let props = &self.props;
        let source = props.icon.get();
        let Some(icon) = source.icon() else {
            return (String::new(), false);
        };
        let mut paint = layered::paint(props.color.get().map_or([0x53, 0x93, 0xFF], rgb_of));
        if props.variant.get() == LayeredVariant::Soft {
            paint.variant = layered::Variant::Soft;
        }
        paint.badge = props
            .badge_color
            .get()
            .map(rgb_of)
            .or_else(|| icon.tone().filter(|_| props.semantic_badge.get()));
        match &*self.player.borrow() {
            Some((of, player)) if *of == source => player.frame(icon, now, &paint),
            // The update that comes next brings the player.
            _ => (icon.svg(&paint), false),
        }
    }
}

/// A layered icon, which goes to a pose and holds it while the mouse is over
/// it.
#[component]
pub fn LayeredIcon(props: LayeredIconProps) -> impl IntoElement {
    let shown = Shown {
        grid: Grid {
            origin: [0.0, -3.0],
            side: 31.0,
            margin: 6.0,
        },
        size: props.size,
        hover: props.hover,
        label: props.label,
    };
    let color = props.color;
    let player = LayeredPlayer {
        props,
        player: RefCell::default(),
    };
    motion::show(shown, player).opacity(move || opacity(color.get()))
}
