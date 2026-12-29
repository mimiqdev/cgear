//! The icon a component is given: one of the functions of `kubai-icons` in
//! Rust, or the packed data of a constant in TSX.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use kubai_icons::{duotone, layered, line};
use nsh_core::element::{JsHost, JsIn, JsOwned, JsValue, PropError, SharedString, TsTypes};

#[derive(Debug, Clone)]
enum Kept<I: 'static> {
    /// No icon was given, which draws nothing.
    Unset,
    Static(&'static I),
    Packed(SharedString, Rc<I>),
}

macro_rules! source {
    ($(#[$doc:meta])* $name:ident, $icon:ty, $unpack:expr) => {
        $(#[$doc])*
        #[derive(Debug, Clone)]
        pub struct $name(Kept<$icon>);

        impl Default for $name {
            fn default() -> Self {
                $name(Kept::Unset)
            }
        }

        impl PartialEq for $name {
            fn eq(&self, other: &Self) -> bool {
                match (self.icon(), other.icon()) {
                    (Some(one), Some(other)) => std::ptr::eq(one, other),
                    (one, other) => one.is_none() && other.is_none(),
                }
            }
        }

        impl From<&'static $icon> for $name {
            fn from(icon: &'static $icon) -> Self {
                $name(Kept::Static(icon))
            }
        }

        impl $name {
            /// The icon, unless none was given.
            pub(crate) fn icon(&self) -> Option<&$icon> {
                match &self.0 {
                    Kept::Unset => None,
                    Kept::Static(icon) => Some(icon),
                    Kept::Packed(_, icon) => Some(icon),
                }
            }

            pub(crate) fn packed(text: SharedString) -> Result<Self, String> {
                if text.is_empty() {
                    return Ok($name::default());
                }
                thread_local! {
                    /// The icons on screen, so that each is read once.
                    static READ: RefCell<HashMap<SharedString, Weak<$icon>>> = RefCell::default();
                }
                READ.with_borrow_mut(|read| {
                    if let Some(icon) = read.get(&text).and_then(Weak::upgrade) {
                        return Ok($name(Kept::Packed(text, icon)));
                    }
                    read.retain(|_, icon| icon.strong_count() > 0);
                    let unpack: fn(&str) -> Result<$icon, String> = $unpack;
                    let icon = Rc::new(unpack(&text)?);
                    read.insert(text.clone(), Rc::downgrade(&icon));
                    Ok($name(Kept::Packed(text, icon)))
                })
            }
        }

        impl JsValue for $name {
            fn ts_type(_: &mut TsTypes) -> String {
                "string".into()
            }

            fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
                let text = SharedString::from_js(value)?;
                $name::packed(text).map_err(|_| value.expected("an icon of this style"))
            }

            fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
                match &self.0 {
                    Kept::Unset | Kept::Static(_) => SharedString::from("").to_js(host),
                    Kept::Packed(text, _) => text.to_js(host),
                }
            }
        }
    };
}

source!(
    /// A line icon: `line::trash()`, or a constant of `kubai-icons-nsh/line`.
    LineSource,
    line::Icon,
    line::Icon::packed
);
source!(
    /// A two-tone icon: `duotone::trash()`, or a constant of
    /// `kubai-icons-nsh/duotone`.
    DuotoneSource,
    duotone::Icon,
    duotone::Icon::packed
);
source!(
    /// A layered icon: `layered::trash()`, or a constant of
    /// `kubai-icons-nsh/layered`.
    LayeredSource,
    layered::Icon,
    |text| {
        let (name, data) = text.split_once(' ').ok_or("no name")?;
        layered::Icon::packed(data, name)
    }
);
