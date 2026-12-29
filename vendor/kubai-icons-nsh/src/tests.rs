use std::fmt::Write as _;
use std::fs::File;
use std::io::BufWriter;
use std::time::Instant;

use kubai_icons::{Paint as Colours, duotone, layered, line};
use nsh_core::canvas::{CanvasOp, Drawing, FillRule, LineCap, LineJoin, Num, Paint, PathOp};

use crate::draw::{self, CURRENT, Layer};

const LINE: ([f64; 2], f64) = ([-6.0, -6.0], 36.0);
const DUOTONE: ([f64; 2], f64) = ([-2.0, -2.0], 20.0);
const LAYERED: ([f64; 2], f64) = ([-6.0, -9.0], 43.0);
/// How wide the pictures are that the comparison looks at, in pixels.
const PIXELS: f64 = 144.0;

fn n(num: &Num) -> f32 {
    num.get(|_| unreachable!("icons bind no numbers"))
}

fn path(ops: &[PathOp]) -> String {
    let mut out = String::from("[");
    for op in ops {
        let (name, numbers) = match op {
            PathOp::MoveTo(x, y) => ("moveTo", vec![n(x), n(y)]),
            PathOp::LineTo(x, y) => ("lineTo", vec![n(x), n(y)]),
            PathOp::QuadTo(v) => ("quadraticCurveTo", v.iter().map(n).collect()),
            PathOp::CubicTo(v) => ("bezierCurveTo", v.iter().map(n).collect()),
            PathOp::Rect(v) => ("rect", v.iter().map(n).collect()),
            PathOp::RoundRect(v, radii) => {
                ("roundRect", v.iter().chain(&radii[..1]).map(n).collect())
            }
            PathOp::Ellipse {
                geometry,
                start,
                end,
                ..
            } => (
                "ellipse",
                geometry.iter().chain([start, end]).map(n).collect(),
            ),
            PathOp::Close => ("closePath", Vec::new()),
            other => panic!("icons have no {other:?}"),
        };
        if out.len() > 1 {
            out.push(',');
        }
        write!(out, "[\"{name}\"").unwrap();
        for number in numbers {
            write!(out, ",{number}").unwrap();
        }
        out.push(']');
    }
    out + "]"
}

fn rule(rule: FillRule) -> &'static str {
    match rule {
        FillRule::EvenOdd => "evenodd",
        FillRule::NonZero => "nonzero",
    }
}

fn paint(paint: &Paint) -> String {
    match paint {
        Paint::Color(color) => format!("\"#{:08x}\"", color.0),
        Paint::Gradient(gradient) => {
            let kind = format!("{:?}", gradient.shape);
            let stops: Vec<String> = gradient
                .stops
                .iter()
                .map(|(at, color)| format!("[{},\"#{:08x}\"]", at.0, color.0))
                .collect();
            format!("{{\"kind\":{kind:?},\"stops\":[{}]}}", stops.join(","))
        }
        other => panic!("icons have no {other:?}"),
    }
}

/// The calls that draw a layer on web canvases, as JSON.
fn replay(layer: &Layer) -> String {
    let drawings: Vec<String> = layer
        .drawings
        .iter()
        .map(|drawing| calls(drawing))
        .collect();
    format!("[{},[{}]]", layer.opacity, drawings.join(","))
}

fn calls(drawing: &Drawing) -> String {
    let calls: Vec<String> = drawing
        .ops
        .iter()
        .map(|op| match op {
            CanvasOp::Save => "[\"save\"]".into(),
            CanvasOp::Restore => "[\"restore\"]".into(),
            CanvasOp::BeginPath => "[\"beginPath\"]".into(),
            CanvasOp::Transform(m) => format!("[\"transform\",{:?}]", m.each_ref().map(n)),
            CanvasOp::SetTransform(_) => panic!("drawings must use relative Transform, not SetTransform"),
            CanvasOp::Path(op) => format!("[\"path\",{}]", path(std::slice::from_ref(op))),
            CanvasOp::Fill(Some(p), r) => format!("[\"fill\",{},\"{}\"]", path(p), rule(*r)),
            CanvasOp::Stroke(Some(p)) => format!("[\"stroke\",{}]", path(p)),
            CanvasOp::Clip(Some(p), r) => format!("[\"clip\",{},\"{}\"]", path(p), rule(*r)),
            CanvasOp::Clip(None, _) => "[\"clip\"]".into(),
            CanvasOp::FillRect(v) => format!("[\"fillRect\",{:?}]", v.each_ref().map(n)),
            CanvasOp::FillStyle(p) => format!("[\"fillStyle\",{}]", paint(p)),
            CanvasOp::StrokeStyle(p) => format!("[\"strokeStyle\",{}]", paint(p)),
            CanvasOp::LineWidth(v) => format!("[\"lineWidth\",{}]", n(v)),
            CanvasOp::LineCap(cap) => format!(
                "[\"lineCap\",\"{}\"]",
                match cap {
                    LineCap::Round => "round",
                    LineCap::Square => "square",
                    LineCap::Butt => "butt",
                }
            ),
            CanvasOp::LineJoin(join) => format!(
                "[\"lineJoin\",\"{}\"]",
                match join {
                    LineJoin::Round => "round",
                    LineJoin::Bevel => "bevel",
                    LineJoin::Miter => "miter",
                }
            ),
            CanvasOp::MiterLimit(limit) => format!("[\"miterLimit\",{limit}]"),
            CanvasOp::LineDash(dashes) => {
                let dashes: Vec<f32> = dashes.iter().map(|dash| dash.0).collect();
                format!("[\"dash\",{dashes:?}]")
            }
            CanvasOp::LineDashOffset(v) => format!("[\"lineDashOffset\",{}]", n(v)),
            CanvasOp::GlobalAlpha(v) => format!("[\"globalAlpha\",{}]", n(v)),
            CanvasOp::Composite(composite) => {
                let mut name = String::new();
                for c in format!("{composite:?}").chars() {
                    if c.is_uppercase() && !name.is_empty() {
                        name.push('-');
                    }
                    name.extend(c.to_lowercase());
                }
                format!("[\"globalCompositeOperation\",\"{name}\"]")
            }
            CanvasOp::ShadowColor(color) => format!("[\"shadowColor\",\"#{:08x}\"]", color.0),
            CanvasOp::ShadowBlur(blur) => format!("[\"shadowBlur\",{}]", blur.0),
            CanvasOp::ShadowOffset(at) => format!("[\"offset\",{},{}]", at.x.0, at.y.0),
            other => panic!("icons have no {other:?}"),
        })
        .collect();
    format!("[{}]", calls.join(","))
}

/// Draws a frame, and writes it next to the SVG it should look like.
fn write(
    out: &mut impl std::io::Write,
    name: &str,
    (origin, side): ([f64; 2], f64),
    drawn: &str,
    like: &str,
) {
    let layers = draw::layers(drawn, PIXELS / side, origin).unwrap();
    let layers: Vec<String> = layers.iter().map(replay).collect();
    let inside = &like[like.find('>').unwrap() + 1..];
    let svg = format!(
        "<svg xmlns='http://www.w3.org/2000/svg' width='{PIXELS}' height='{PIXELS}' viewBox='{} {side} {side}' fill='none'>{inside}",
        origin.map(|v| v.to_string()).join(" ")
    );
    writeln!(
        out,
        "[{name:?},{},[{}]]",
        format!("{svg:?}").replace("\\'", "'"),
        layers.join(",")
    )
    .unwrap();
}

/// The times of a motion that are looked at, in milliseconds.
const TIMES: [f64; 2] = [170.0, 900.0];

/// Writes what `compare.mjs` compares.
#[test]
#[ignore = "compare.mjs runs it"]
fn pictures() {
    let folder = std::path::PathBuf::from(std::env::var("KUBAI_PICTURES").unwrap());
    let file = |name: &str| BufWriter::new(File::create(folder.join(name)).unwrap());
    let (mut rest, mut moving) = (file("line.jsonl"), file("line-motion.jsonl"));
    for (name, icon) in line::ALL {
        let icon = icon();
        for variant in [
            line::Variant::Outline,
            line::Variant::LineDuo,
            line::Variant::Fill,
            line::Variant::SolidTint,
        ] {
            let look = icon.look(variant, 2.0);
            let paint = line::paint([0x1D, 0x4E, 0xD8]);
            let mut player = line::Player::default();
            let (svg, _) = player.frame(look, 0.0, &paint);
            let title = format!("{name} {variant:?}");
            write(&mut rest, &title, LINE, &svg, &svg);
            player.hover(look, true, 0.0);
            for time in TIMES {
                let (svg, _) = player.frame(look, time, &paint);
                write(&mut moving, &format!("{title} {time}"), LINE, &svg, &svg);
            }
        }
    }
    let mut out = file("line-current.jsonl");
    for (name, icon) in line::ALL {
        for variant in [line::Variant::LineDuo, line::Variant::SolidTint] {
            let look = icon().look(variant, 1.5);
            let player = line::Player::default();
            let like = player.frame(look, 0.0, &line::paint([0, 0, 0])).0;
            let drawn = player.frame(look, 0.0, &current()).0;
            write(
                &mut out,
                &format!("{name} {variant:?}"),
                LINE,
                &drawn,
                &like,
            );
        }
    }
    let mut out = file("duotone.jsonl");
    for (name, icon) in duotone::ALL {
        let icon = icon();
        let paint = duotone::paint([0x5A, 0x76, 0xF2]);
        let svg = icon.svg(&paint);
        write(&mut out, name, DUOTONE, &svg, &svg);
        let mut player = duotone::Player::default();
        player.hover(icon, true, 0.0);
        for time in TIMES {
            let (svg, _) = player.frame(icon, time, &paint);
            write(&mut out, &format!("{name} {time}"), DUOTONE, &svg, &svg);
        }
    }
    let (mut rest, mut moving) = (file("layered.jsonl"), file("layered-motion.jsonl"));
    for (index, (name, icon)) in layered::ALL.iter().enumerate() {
        let icon = icon();
        let mut paint = layered::paint([0x53, 0x93, 0xFF]);
        if index % 4 == 3 {
            paint.variant = layered::Variant::Soft;
        }
        let svg = icon.svg(&paint);
        write(&mut rest, name, LAYERED, &svg, &svg);
        let mut player = layered::Player::default();
        player.hover(icon, true, 0.0);
        player.select(icon, true, 0.0);
        for time in TIMES {
            let (svg, _) = player.frame(icon, time, &paint);
            write(&mut moving, &format!("{name} {time}"), LAYERED, &svg, &svg);
        }
    }
}

#[test]
fn relative_transforms_preserve_base_dpr_matrix() {
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
        <path d="M2 2h20v20H2z" fill="#000"/>
        <g transform="translate(12 12) rotate(45) scale(0.5)">
            <path d="M-4 -4h8v8h-8z" fill="#fff"/>
        </g>
        <g transform="scale(0 0)">
            <path d="M0 0h4v4H0z" fill="#f00"/>
        </g>
        <g transform="translate(3 4)">
            <path d="M0 0h6v6H0z" fill="#0f0"/>
        </g>
    </svg>"##;
    let scale = 14.0 / 24.0;
    let origin = [-6.0, -6.0];
    let layers = draw::layers(svg, scale, origin).unwrap();
    assert!(!layers.is_empty());

    // Simulate an HTML5 canvas starting at devicePixelRatio = 2.0 (and 1.0 / 3.0).
    for dpr in [1.0_f64, 2.0, 3.0] {
        let base = [dpr, 0.0, 0.0, dpr, 0.0, 0.0];
        let mut ctm = base;
        let mut stack = Vec::new();
        let mut seen_fills = Vec::new();
        let mul = |a: [f64; 6], b: [f64; 6]| {
            [
                a[0] * b[0] + a[2] * b[1],
                a[1] * b[0] + a[3] * b[1],
                a[0] * b[2] + a[2] * b[3],
                a[1] * b[2] + a[3] * b[3],
                a[0] * b[4] + a[2] * b[5] + a[4],
                a[1] * b[4] + a[3] * b[5] + a[5],
            ]
        };
        for layer in &layers {
            for drawing in &layer.drawings {
                for op in &drawing.ops {
                    match op {
                        CanvasOp::Save => stack.push(ctm),
                        CanvasOp::Restore => ctm = stack.pop().expect("balanced save/restore"),
                        CanvasOp::Transform(m) => {
                            let step = m.each_ref().map(|v| f64::from(n(v)));
                            ctm = mul(ctm, step);
                        }
                        CanvasOp::SetTransform(_) => {
                            panic!("SetTransform would overwrite Web DPR base transform");
                        }
                        CanvasOp::Fill(..) => seen_fills.push(ctm),
                        _ => {}
                    }
                }
            }
        }
        assert!(stack.is_empty(), "save/restore stack must remain balanced");
        assert_eq!(seen_fills.len(), 4);

        let expect_close = |actual: [f64; 6], expected: [f64; 6], label: &str| {
            for (i, (a, e)) in actual.iter().zip(expected).enumerate() {
                assert!(
                    (a - e).abs() < 1e-4,
                    "dpr={dpr} {label}[{i}]: got {a}, expected {e}"
                );
            }
        };
        // First path: scale(14/24) translated by -origin*scale = 3.5.
        expect_close(
            seen_fills[0],
            [dpr * scale, 0.0, 0.0, dpr * scale, dpr * 3.5, dpr * 3.5],
            "base path",
        );
        // Second path: rotated 45 deg, scaled 0.5 around (12, 12) in icon units.
        let (s, c) = 45.0_f64.to_radians().sin_cos();
        let k = dpr * scale * 0.5;
        let tx = dpr * (12.0 * scale + 3.5);
        expect_close(
            seen_fills[1],
            [k * c, k * s, -k * s, k * c, tx, tx],
            "rotated path",
        );
        // Third path: singular scale(0, 0) sibling must not poison the fourth path.
        expect_close(
            seen_fills[2],
            [0.0, 0.0, 0.0, 0.0, dpr * 3.5, dpr * 3.5],
            "singular path",
        );
        // Fourth path: translate(3, 4) after singular sibling.
        expect_close(
            seen_fills[3],
            [
                dpr * scale,
                0.0,
                0.0,
                dpr * scale,
                dpr * (3.0 * scale + 3.5),
                dpr * (4.0 * scale + 3.5),
            ],
            "post-singular path",
        );
    }
}

#[test]
fn real_kubai_icons_emit_no_set_transform() {
    let paint = current();
    for (name, make) in [
        ("plus", line::plus as fn() -> &'static line::Icon),
        ("settings", line::settings),
        ("search", line::search),
        ("trash", line::trash),
        ("git_branch", line::git_branch),
    ] {
        let icon = make();
        let look = icon.look(line::Variant::Outline, 1.8);
        let mut player = line::Player::default();
        player.hover(look, false, 0.0);
        let (svg, _) = player.frame(look, 0.0, &paint);
        let layers = draw::layers(&svg, 14.0 / 24.0, [-6.0, -6.0]).unwrap();
        for layer in &layers {
            for drawing in &layer.drawings {
                assert!(
                    !drawing
                        .ops
                        .iter()
                        .any(|op| matches!(op, CanvasOp::SetTransform(_))),
                    "icon {name} emitted CanvasOp::SetTransform"
                );
            }
        }
        // Verify animated hover frames as well (covers clips/masks/rotations).
        player.hover(look, true, 100.0);
        for t in [120.0, 200.0, 350.0] {
            let (svg, _) = player.frame(look, t, &paint);
            let layers = draw::layers(&svg, 14.0 / 24.0, [-6.0, -6.0]).unwrap();
            for layer in &layers {
                for drawing in &layer.drawings {
                    assert!(
                        !drawing
                            .ops
                            .iter()
                            .any(|op| matches!(op, CanvasOp::SetTransform(_))),
                        "icon {name} hover frame t={t} emitted CanvasOp::SetTransform"
                    );
                }
            }
        }
    }
    // Check duotone and layered icons with masks/shadows/clips.
    let duo_paint = duotone::paint([0x5A, 0x76, 0xF2]);
    let duo = duotone::camera();
    let mut duo_player = duotone::Player::default();
    duo_player.jump(false);
    let (svg, _) = duo_player.frame(duo, 0.0, &duo_paint);
    let layers = draw::layers(&svg, 1.0, DUOTONE.0).unwrap();
    for layer in &layers {
        for drawing in &layer.drawings {
            assert!(
                !drawing
                    .ops
                    .iter()
                    .any(|op| matches!(op, CanvasOp::SetTransform(_))),
                "duotone camera emitted CanvasOp::SetTransform"
            );
        }
    }
    let lay_paint = layered::paint([0x53, 0x93, 0xFF]);
    let lay = layered::folder_plus();
    let mut lay_player = layered::Player::default();
    lay_player.jump(false);
    let (svg, _) = lay_player.frame(lay, 0.0, &lay_paint);
    let layers = draw::layers(&svg, 1.0, LAYERED.0).unwrap();
    for layer in &layers {
        for drawing in &layer.drawings {
            assert!(
                !drawing
                    .ops
                    .iter()
                    .any(|op| matches!(op, CanvasOp::SetTransform(_))),
                "layered folder_plus emitted CanvasOp::SetTransform"
            );
        }
    }
}

fn current() -> Colours {
    Colours {
        light: format!("{CURRENT}@0.42"),
        fill: format!("{CURRENT}@0.2"),
        ..Colours::solid(CURRENT)
    }
}

/// How long a frame takes, from the player to the canvas operations.
#[test]
#[ignore = "a measurement: cargo test --release -- --ignored --nocapture speed"]
fn speed() {
    fn measure(style: &str, mut frame: impl FnMut(usize, f64) -> (String, [f64; 2]), count: usize) {
        let mut times: Vec<[f64; 2]> = Vec::new();
        let mut canvases = [0; 6];
        for index in 0..count {
            for step in 0..8 {
                let start = Instant::now();
                let (svg, origin) = frame(index, f64::from(step) * 60.0);
                let middle = start.elapsed();
                let layers = draw::layers(&svg, 1.0, origin).unwrap();
                times.push([middle, start.elapsed()].map(|t| t.as_secs_f64() * 1e6));
                let count: usize = layers.iter().map(|layer| layer.drawings.len()).sum();
                canvases[count.min(6) - 1] += 1;
            }
        }
        times.sort_by(|a, b| a[1].total_cmp(&b[1]));
        let at = |part: f64| times[((times.len() - 1) as f64 * part) as usize];
        println!(
            "{style}: median {:.0?} µs, 99% {:.0?} µs, most {:.0?} µs (SVG, all); canvases {canvases:?}",
            at(0.5),
            at(0.99),
            at(1.0)
        );
    }
    for variant in [line::Variant::Outline, line::Variant::Fill] {
        let paint = line::paint([0, 0, 0]);
        measure(
            &format!("line {variant:?}"),
            |index, time| {
                let look = line::ALL[index].1().look(variant, 2.0);
                let mut player = line::Player::default();
                player.hover(look, true, 0.0);
                (player.frame(look, time, &paint).0, LINE.0)
            },
            line::ALL.len(),
        );
    }
    let paint = duotone::paint([0, 0, 0]);
    measure(
        "duotone",
        |index, time| {
            let icon = duotone::ALL[index].1();
            let mut player = duotone::Player::default();
            player.hover(icon, true, 0.0);
            (player.frame(icon, time, &paint).0, DUOTONE.0)
        },
        duotone::ALL.len(),
    );
    let paint = layered::paint([0, 0, 0]);
    measure(
        "layered",
        |index, time| {
            let icon = layered::ALL[index].1();
            let mut player = layered::Player::default();
            player.hover(icon, true, 0.0);
            (player.frame(icon, time, &paint).0, LAYERED.0)
        },
        layered::ALL.len(),
    );
}
