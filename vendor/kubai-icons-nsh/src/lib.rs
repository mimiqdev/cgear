//! [Kubai Icons](https://icons.kubai.design/) for [Native Shell](https://nsh.dev)
//! (NSH) apps, in every style and with their hover motion. NSH draws them as
//! vectors on its canvas, with no web view.
//!
//! ```
//! use kubai_icons_nsh::{line, line_icon};
//! use nsh_core::prelude::*;
//!
//! #[component]
//! fn Trash() -> impl IntoElement {
//!     line_icon().icon(line::trash()).size(20.0).stroke_width(1.5)
//! }
//! ```
//!
//! [`LineIcon`], [`DuotoneIcon`] and [`LayeredIcon`] show the icons of
//! [`line`], [`duotone`] and [`layered`], which have a function for each. TSX
//! imports the same components and a constant for each icon:
//!
//! ```tsx
//! import { LineIcon, Trash } from "kubai-icons-nsh/line";
//!
//! <LineIcon icon={Trash} size={20} strokeWidth={1.5} />
//! ```

mod draw;
mod motion;
mod source;
mod styles;
#[cfg(test)]
mod tests;

pub use kubai_icons::{duotone, layered, line};
pub use source::{DuotoneSource, LayeredSource, LineSource};
pub use styles::{
    DuotoneIcon, DuotoneIconProps, LayeredIcon, LayeredIconProps, LayeredVariant, LineIcon,
    LineIconProps, LineVariant, duotone_icon, layered_icon, line_icon,
};

use nsh_core::prelude::*;

/// What TSX imports from `kubai-icons-nsh/native`. The modules an app imports,
/// such as `kubai-icons-nsh/line`, hand the components on with the icons.
#[native_module("kubai-icons-nsh/native")]
fn native(registry: &mut Registry) {
    registry.register::<LineIcon>();
    registry.register::<DuotoneIcon>();
    registry.register::<LayeredIcon>();
}

/// The examples of the README, which are compiled as tests.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct Readme;
