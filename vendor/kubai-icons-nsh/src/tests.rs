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
            CanvasOp::SetTransform(m) => format!("[\"transform\",{:?}]", m.each_ref().map(n)),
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
