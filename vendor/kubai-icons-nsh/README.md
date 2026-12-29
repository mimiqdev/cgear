# Kubai Icons for NSH

> **Vendored in C-Gear (temporary):** Copied from `kubai-icons-nsh` `0.38.0` with two patches: (1) a wasm32 fix in `src/motion.rs` (`at.checked_duration_since(start).unwrap_or(Duration::ZERO)` → `at.saturating_duration_since(start)`, and removed the unused `std::time::Duration` import) because upstream `0.38.0` breaks `nsh package . --target web` on `wasm32-unknown-unknown`; (2) a HiDPI Web canvas fix in `src/draw.rs` replacing `CanvasOp::SetTransform` with relative `CanvasOp::Transform` deltas tracked across `save()`/`restore()` (with safe handling for singular matrices) because NSH Web 0.11.1 passes `setTransform` directly to the HTML5 2D context and wipes out the `devicePixelRatio`/zoom base matrix (causing icons to render at `1/dpr` size pinned to the top-left corner). Also adds an empty `[workspace]` table in `Cargo.toml` to isolate it from C-Gear's root Cargo workspace. Remove this vendored directory and switch `nsh.json` back to the registry dependency once both upstream fixes land.

[Kubai Icons](https://icons.kubai.design/) for [Native Shell](https://github.com/longbridge/nsh) (NSH) apps, in Rust and in TSX: thousands of icons in three styles (layered, two-tone and line), each with a hover motion of its own. NSH draws them as vectors on its canvas, sharp at any size, with no web view and no images to load.

It needs NSH 0.11 or later. Versions follow the npm packages.

## In TSX

```bash
nsh add kubai-icons-nsh
```

```tsx
import { View } from "nsh";
import { LineIcon, TrashIcon } from "kubai-icons-nsh/line";
import { DuotoneIcon, CameraIcon } from "kubai-icons-nsh/duotone";
import { LayeredIcon, FolderPlusIcon } from "kubai-icons-nsh/layered";

<View class="flex-row gap-4 text-red-600">
  <LineIcon icon={TrashIcon} size={20} strokeWidth={1.5} label="Delete" />
  <DuotoneIcon icon={CameraIcon} color="#5a76f2" />
  <LayeredIcon icon={FolderPlusIcon} semanticBadge />
</View>;
```

An icon is a constant named as in the web packages: `alarm-clock` is `AlarmClock`, or `AlarmClockIcon`. The bundle holds only the icons it imports.

## In Rust

```bash
cargo add kubai-icons-nsh
```

```rust
use kubai_icons_nsh::{duotone, duotone_icon, layered, layered_icon, line, line_icon};
use nsh_core::prelude::*;

#[component]
fn Icons() -> impl IntoElement {
    view()
        .flex_row()
        .child(line_icon().icon(line::trash()).size(20.0).stroke_width(1.5).label("Delete"))
        .child(duotone_icon().icon(duotone::camera()))
        .child(layered_icon().icon(layered::folder_plus()).semantic_badge(true))
}
```

`line`, `duotone` and `layered` are the modules of the [`kubai-icons`](https://crates.io/crates/kubai-icons) crate, with a function for each icon: `alarm-clock` is `line::alarm_clock()`. The executable holds only the icons it names.

## Props

| TSX | Rust | Style | |
| --- | --- | --- | --- |
| `icon` | `icon` | all | The icon. |
| `size` | `size` | all | Width and height in points. Default 24. |
| `color` | `color` | all | A line icon takes the text colour around it when this is left out, a two-tone one is `#5A76F2` and a layered one `#5393FF`. |
| `hover` | `hover` | all | Plays the motion while it is `true`. When it is left out, the motion follows the mouse over the icon. |
| `label` | `label` | all | What screen readers say. Without it the icon is decorative and hidden from them. |
| `badgeColor` | `badge_color` | all | The colour of a corner badge, such as a plus or a check. |
| `semanticBadge` | `semantic_badge` | line, layered | Gives the badge the colour of what it means, such as green for a plus. |
| `variant` | `variant` | line | `"outline"`, `"line-duo"`, `"fill"` or `"solid-tint"`; `LineVariant` in Rust. |
| `strokeWidth` | `stroke_width` | line | The width of the lines, of the 24 units the icon is wide. Default 2. |
| `lightColor` | `light_color` | line, two-tone | The light parts of `line-duo`, or the body of a two-tone icon. |
| `fillColor` | `fill_color` | line | The filled areas of `solid-tint`. |
| `variant` | `variant` | layered | `"color"` or `"soft"`; `LayeredVariant` in Rust. |
| `active` | `active` | layered | Turns on an icon that has an on state, such as a bookmark. |

Every prop can change at any time, and in Rust takes a value, a signal or a closure.

## Motion

- A line icon plays its motion once and comes back to rest. A looping one stops at the end of a cycle after the mouse has left.
- A two-tone or layered icon goes to a pose and holds it while it is hovered.
- To play the motion of an icon in a button, give the button's hover to `hover`:

  ```tsx
  const hovered = signal(false);

  <View onPress={remove} onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
    <LineIcon icon={TrashIcon} hover={hovered()} />
    <Text>Delete</Text>
  </View>;
  ```

- When the system asks for less motion, line icons keep still and the others go to their pose at once.
- An icon at rest asks for no frames.

## Differences from the web

- With no `color`, the light parts of a line icon are the text colour made transparent, so they suit any background. On the web they are mixed toward white.
- The soft end of the light on a layered icon's edges is left out below about 36 points, where it does not show.

## New versions of NSH

NSH has a new version about every week. This package accepts all from 0.11 on, and a workflow in the repository tests each new one on the day after it is out. If one does not work, look for an [open issue](https://github.com/kubai087/kubai-icons/issues) before you report it.

[MIT](LICENSE). The letters in a few layered icons are outlines of the Go fonts, whose licence is in `THIRD-PARTY-NOTICES.txt`.
